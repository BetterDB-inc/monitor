import { Client, ClientBase, ClientConfig, Pool, PoolClient, PoolConfig } from 'pg';
import { KV_CACHE_SAMPLE_COUNTER_COLUMNS } from './kv-cache-sample-columns';
import { isTrueFlag } from '../../config/env-normalize';
import { chunkedPostgresDelete } from './postgres-chunked-delete';
import { decodeCounterSnapshots, encodeCounterSnapshots } from './capture-counter-snapshots.codec';
import { LOG_RUN_ID_UNIQUE_INDEXES } from './log-run-id-indexes';
import { POSTGRES_LEGACY_ANOMALY_BACKFILL } from './anomaly-kind-backfill';
import { toIncidentBoundary } from './incident-boundary-row';
import { otelSpanCap, otelSpanCapCheckInterval, otelSpanLowWaterMark } from '../otel-span-cap';
import { randomUUID } from 'crypto';
import { normalizeMemoryLimitBytes } from '../../connections/memory-limit';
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
  LOAD_SAMPLE_ADDED_COLUMNS,
  LOAD_SAMPLE_COLUMNS,
  LOAD_SAMPLE_COMMIT_XID,
  LOAD_SAMPLE_STORED_AT,
  LOAD_SAMPLE_WATERMARK_POSTGRES,
  LOAD_SAMPLE_WATERMARK_POSTGRES_SETUP,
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
import {
  ACTIONS_DDL,
  ACTIONS_ADDED_COLUMNS,
  ACTION_MODES_ADDED_COLUMNS,
  ACTION_MODES_OF_CONNECTION,
  actionModeFromRow,
  ACTION_LOCK_PREFIX_PATTERN,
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
  ActionLockTaken,
  lostActionStart,
  openActionTaken,
  parseActionCursor,
  actionIgnoreFromRow,
} from './action-rows';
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
  ReadinessDimension,
  ScalingReadinessSettings,
  PlacementPolicy,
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
  AnomalyQueryOptions,
  IncidentBoundaryQuery,
  StoredIncidentBoundary,
  CorrelatedGroupQueryOptions,
  AnomalyStats,
  AppSettings,
  AuditQueryOptions,
  AuditStats,
  ClientAnalyticsStats,
  ClientSnapshotQueryOptions,
  ClientCaptureReadBounds,
  ClientCaptureRowCount,
  ClientCaptureSummary,
  ClientTimeSeriesPoint,
  CommandLogQueryOptions,
  CommandLogType,
  CommandStatsHistoryQueryOptions,
  DatabaseConnectionConfig,
  HotKeyEntry,
  HotKeyQueryOptions,
  KeyAnalyticsSummary,
  KeyPatternQueryOptions,
  KeyPatternSnapshot,
  LatencySnapshotQueryOptions,
  MemorySnapshotQueryOptions,
  SlowLogQueryOptions,
  StoragePort,
  StoredAclEntry,
  StoredAnomalyEvent,
  StoredBulkDeleteAudit,
  BulkDeleteAuditQueryOptions,
  StoredClientSnapshot,
  StoredCommandLogEntry,
  StoredCommandStatsSample,
  StoredLatencyStatsSample,
  StoredReplicationDivergenceWindow,
  ReplicationDivergenceWindowQueryOptions,
  LatencyStatsHistoryQueryOptions,
  StoredAiCacheSample,
  AiCacheHistoryQueryOptions,
  StoredOtelSpan,
  OtelTraceSummary,
  OtelTraceQueryOptions,
  StoredCorrelatedGroup,
  StoredLatencyHistogram,
  StoredLatencySnapshot,
  StoredMemorySnapshot,
  StoredSlowLogEntry,
  Webhook,
  WebhookDelivery,
  WebhookEventType,
  StoredCaptureSession,
  CaptureSessionQueryOptions,
  StoredCaptureChunk,
  CaptureSessionPatch,
  CaptureChunkStats,
  UpdateCaptureSessionOptions,
  StoredCaptureTrigger,
  CaptureTriggerQueryOptions,
  CaptureTriggerPatch,
  CaptureTriggerStatus,
  StoredScheduledCapture,
  ScheduledCaptureQueryOptions,
  ScheduledCapturePatch,
  PlacementActionExpect,
  PlacementCreateOptions,
  PlacementRollbackLink,
} from '../../common/interfaces/storage-port.interface';
import type {
  ActorSource,
  AppendProposalAuditInput,
  AppliedResult,
  CacheType,
  CreateCacheProposalInput,
  CveScanResult,
  ListCacheProposalsOptions,
  MetricForecastSettings,
  MetricKind,
  ProposalAuditEvent,
  ProposalPayload,
  ProposalStatus,
  ProposalType,
  StoredCacheProposal,
  StoredCacheProposalAudit,
  StoredCveDataset,
  UpdateProposalStatusInput,
  VectorIndexSnapshot,
  VectorIndexSnapshotQueryOptions,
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
  MemoryForgetPayload,
} from '@betterdb/shared';
import type {
  StoredMemoryProposal,
  StoredMemoryProposalAudit,
  CreateMemoryProposalInput,
  ListMemoryProposalsOptions,
  UpdateMemoryProposalStatusInput,
  AppendMemoryProposalAuditInput,
  AgentToken,
  TokenType,
} from '@betterdb/shared';
import { PostgresDialect, RowMappers } from './base-sql.adapter';
import type { ClientAnalyticsRollup, ClientSnapshotGroupRow } from '@betterdb/shared';
import {
  CLIENT_REOPEN_TOLERANCE_MS,
  clientAddrIp,
  clientCaptureSummaryFromSql,
  foldClientAnalyticsStats,
  mapClientAnalyticsRollupRow,
  type ClientCaptureSqlRow,
} from './client-analytics-stats';
import { WebhookPostgresRepository } from './repositories/webhook.postgres.repository';
import { SlowLogPostgresRepository } from './repositories/slowlog.postgres.repository';
import { InvitationPostgresRepository } from './repositories/invitation.postgres.repository';
import type { InvitationRepository } from '../../common/interfaces/invitation-repository.interface';
import { ActivityPostgresRepository } from './repositories/activity.postgres.repository';
import { LogCaptureGapPostgresRepository } from './repositories/log-capture-gap.postgres.repository';
import type { LogCaptureGapRepository } from '../../common/interfaces/log-capture-gap-repository.interface';
import type { ActivityRepository } from '../../common/interfaces/activity-repository.interface';
import { encodeCveSnapshots } from './cve-snapshots.codec';
import { readCveDataset, readCveScanResult } from './cve-storage.schema';

// 18 columns a row keeps one insert well under the 65535 parameters postgres allows.
const LOAD_SAMPLE_INSERT_BATCH = 500;

/** addr with a trailing ':<digits>' port stripped; mirrors clientAddrIp(). */
const PG_CLIENT_IP_EXPR = "regexp_replace(addr, ':[0-9]+$', '')";

// Domain-specific repositories (webhooks, slowlog extracted). Remaining domains to extract:
// ACL, anomaly, commandlog, latency, memory, hotkeys, settings,
// agent-tokens, metric-forecasts, client-snapshots, key-patterns, vector-index-snapshots.

export interface PostgresAdapterConfig {
  connectionString: string;
  schema?: string; // PostgreSQL schema for tenant isolation
  /**
   * How long the background analytics index build waits before re-checking
   * when another session holds its advisory lock. Defaults to
   * ANALYTICS_INDEX_LOCK_RETRY_MS; tests shorten it.
   */
  indexLockRetryMs?: number;
  /**
   * How long initialize() waits for the schema-setup lock before failing.
   * Defaults to SCHEMA_SETUP_LOCK_DEADLINE_MS; tests shorten it.
   */
  schemaLockWaitMs?: number;
}

/** Default wait between re-checks while another session holds an analytics index build lock. */
export const ANALYTICS_INDEX_LOCK_RETRY_MS = 30_000;

/**
 * Session advisory lock serialising schema setup (initialize) with the
 * background index builds, per schema: advisory locks are database-wide, so
 * the key includes current_schema() and per-tenant schemas in one database do
 * not block each other.
 */
const SCHEMA_SETUP_LOCK_SQL = `SELECT key, pg_try_advisory_lock(key) AS locked FROM (
  SELECT hashtext('betterdb.schema-setup:' || current_schema()) AS key
) k`;
/** Poll interval while another session holds the schema-setup lock. */
const SCHEMA_SETUP_LOCK_POLL_MS = 100;
/** Log a line this often while waiting for the schema-setup lock. */
const SCHEMA_SETUP_LOCK_LOG_MS = 30_000;
/**
 * Upper bound on initialize()'s wait for the schema-setup lock. A replica that
 * starts while another session builds an analytics index on a large table
 * waits for that build; this turns an indefinite wait into a startup error
 * the orchestrator can retry. The background builder's own wait is unbounded.
 */
export const SCHEMA_SETUP_LOCK_DEADLINE_MS = 10 * 60_000;
const BACKEND_EXIT_POLL_MS = 50;
const BACKEND_EXIT_DEADLINE_MS = 5_000;

type PgNumeric = string | number;
type PgJsonb<T> = T | string;

interface CacheProposalRow {
  id: string;
  connection_id: string;
  cache_name: string;
  cache_type: CacheType;
  proposal_type: ProposalType;
  proposal_payload: PgJsonb<ProposalPayload>;
  reasoning: string | null;
  status: ProposalStatus;
  proposed_by: string | null;
  proposed_at: PgNumeric;
  reviewed_by: string | null;
  reviewed_at: PgNumeric | null;
  applied_at: PgNumeric | null;
  applied_result: PgJsonb<AppliedResult> | null;
  expires_at: PgNumeric;
}

interface CacheProposalAuditRow {
  id: string;
  proposal_id: string;
  event_type: ProposalAuditEvent;
  event_payload: PgJsonb<Record<string, unknown>> | null;
  event_at: PgNumeric;
  actor: string | null;
  actor_source: ActorSource;
}

interface MemoryProposalRow {
  id: string;
  connection_id: string;
  store_name: string;
  proposal_type: 'forget';
  proposal_payload: PgJsonb<Record<string, unknown>>;
  reasoning: string | null;
  status: ProposalStatus;
  proposed_by: string | null;
  proposed_at: PgNumeric;
  reviewed_by: string | null;
  reviewed_at: PgNumeric | null;
  applied_at: PgNumeric | null;
  applied_result: PgJsonb<AppliedResult> | null;
  expires_at: PgNumeric;
}

interface MemoryProposalAuditRow {
  id: string;
  proposal_id: string;
  event_type: ProposalAuditEvent;
  event_payload: PgJsonb<Record<string, unknown>> | null;
  event_at: PgNumeric;
  actor: string | null;
  actor_source: ActorSource;
}

interface AgentTokenPgRow {
  id: string;
  name: string;
  type: string | null;
  token_hash: string;
  created_at: PgNumeric;
  expires_at: PgNumeric;
  revoked_at: PgNumeric | null;
  last_used_at: PgNumeric | null;
  user_id: string | null;
}

function toAgentToken(row: AgentTokenPgRow): AgentToken {
  return {
    id: row.id,
    name: row.name,
    type: row.type === 'mcp' ? 'mcp' : 'agent',
    tokenHash: row.token_hash,
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    revokedAt: row.revoked_at === null ? null : Number(row.revoked_at),
    lastUsedAt: row.last_used_at === null ? null : Number(row.last_used_at),
    userId: row.user_id,
  };
}

// The `WITH RECURSIVE dbs(db) AS (...)` loose index scan that enumerates the
// populated logical databases: one MIN(db) seek per database, since Postgres
// has no skip scan for DISTINCT over an index prefix (a plain SELECT DISTINCT db
// would walk every index entry — O(history)). Returns just the CTE definition
// (callers append their own SELECT). The `where` fragment is spliced twice (the
// anchor and the recursive step); its $n placeholders are positional so reuse
// binds the same values. Shared by getKeyPatternSnapshots and
// getKeyAnalyticsDatabases.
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
  `;
}

async function insertPlacementRow(
  client: PoolClient,
  table: string,
  values: { columns: string[]; params: unknown[] },
): Promise<Record<string, unknown>> {
  const result = await client.query(
    `INSERT INTO ${table} (${values.columns.join(', ')})
     VALUES (${values.columns.map((_, index) => `$${index + 1}`).join(', ')})
     RETURNING *`,
    values.params,
  );
  return result.rows[0];
}

async function insertPlacementAction(
  client: PoolClient,
  action: PlacementAction,
  steps: readonly PlacementStep[],
): Promise<PlacementAction> {
  const row = await insertPlacementRow(
    client,
    'placement_actions',
    placementColumns(PLACEMENT_ACTION_COLUMNS, action),
  );
  for (const step of steps) {
    await insertPlacementRow(
      client,
      'placement_steps',
      placementColumns(PLACEMENT_STEP_COLUMNS, step),
    );
  }
  return placementFromRow(PLACEMENT_ACTION_COLUMNS, row);
}

const ANOMALY_EVENT_COLUMNS = `id, timestamp, metric_type, anomaly_type, severity,
        value, baseline, std_dev, z_score, threshold,
        message, correlation_id, related_metrics, replica_addr, node_addr, node, dedupe_key, commands, event_sequence,
        kind, retry_trigger, fleet_episode_id, cluster_wide, affected_connections, scope_connections, fleet_joined_late,
        resolved, resolved_at, duration_ms,
        source_host, source_port, connection_id, scope_id`;

const ANOMALY_EVENT_WIDTH = 33;

const ANOMALY_EVENT_ON_CONFLICT = `ON CONFLICT (id) DO UPDATE SET
        correlation_id = COALESCE(EXCLUDED.correlation_id, anomaly_events.correlation_id),
        related_metrics = COALESCE(EXCLUDED.related_metrics, anomaly_events.related_metrics),
        message = COALESCE(EXCLUDED.message, anomaly_events.message),
        scope_id = COALESCE(anomaly_events.scope_id, EXCLUDED.scope_id),
        replica_addr = COALESCE(EXCLUDED.replica_addr, anomaly_events.replica_addr),
        node_addr = COALESCE(EXCLUDED.node_addr, anomaly_events.node_addr),
        node = COALESCE(anomaly_events.node, EXCLUDED.node),
        dedupe_key = COALESCE(EXCLUDED.dedupe_key, anomaly_events.dedupe_key),
        commands = COALESCE(anomaly_events.commands, EXCLUDED.commands),
        event_sequence = COALESCE(anomaly_events.event_sequence, EXCLUDED.event_sequence),
        kind = COALESCE(anomaly_events.kind, EXCLUDED.kind),
        retry_trigger = COALESCE(anomaly_events.retry_trigger, EXCLUDED.retry_trigger),
        fleet_episode_id = COALESCE(anomaly_events.fleet_episode_id, EXCLUDED.fleet_episode_id),
        cluster_wide = COALESCE(EXCLUDED.cluster_wide, anomaly_events.cluster_wide),
        affected_connections = COALESCE(EXCLUDED.affected_connections, anomaly_events.affected_connections),
        scope_connections = COALESCE(EXCLUDED.scope_connections, anomaly_events.scope_connections),
        fleet_joined_late = COALESCE(anomaly_events.fleet_joined_late, EXCLUDED.fleet_joined_late),
        resolved = anomaly_events.resolved OR EXCLUDED.resolved,
        resolved_at = COALESCE(anomaly_events.resolved_at, EXCLUDED.resolved_at),
        duration_ms = COALESCE(anomaly_events.duration_ms, EXCLUDED.duration_ms)`;

function anomalyEventUpsert(rows: number): string {
  const values = Array.from(
    { length: rows },
    (_, row) =>
      `(${Array.from({ length: ANOMALY_EVENT_WIDTH }, (_, column) => `$${row * ANOMALY_EVENT_WIDTH + column + 1}`).join(', ')})`,
  );
  return `INSERT INTO anomaly_events (${ANOMALY_EVENT_COLUMNS}) VALUES ${values.join(', ')}
      ${ANOMALY_EVENT_ON_CONFLICT}`;
}

const ANOMALY_EVENT_UPSERT = anomalyEventUpsert(1);

function anomalyEventParams(event: StoredAnomalyEvent, connectionId: string): unknown[] {
  return [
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
    event.relatedMetrics ?? null,
    event.replicaAddr ?? null,
    event.nodeAddr ?? null,
    event.node ? JSON.stringify(event.node) : null,
    event.dedupeKey ?? null,
    event.commands ?? null,
    event.eventSequence ?? null,
    event.kind ?? null,
    event.retryTrigger ?? null,
    event.fleetEpisodeId ?? null,
    event.clusterWide ?? null,
    event.affectedConnections ?? null,
    event.scopeConnections ?? null,
    event.fleetJoinedLate ?? null,
    event.resolved,
    event.resolvedAt || null,
    event.durationMs || null,
    event.sourceHost || null,
    event.sourcePort || null,
    connectionId,
    event.scopeId ?? null,
  ];
}

export class PostgresAdapter implements StoragePort, RawDatabaseHandleProvider {
  private pool: Pool | null = null;
  private ready: boolean = false;
  /** Connection settings shared by the pool and the dedicated index-build client. */
  private clientConfig: ClientConfig | null = null;
  /**
   * Dedicated (non-pooled) connection running the background analytics index
   * builds, and the build itself. close() ends the connection instead of
   * waiting for a build that can take minutes; see ensureAnalyticsIndexes.
   */
  private indexBuildClient: Client | null = null;
  /** Backend pid of indexBuildClient, so close() can cancel its server-side build. */
  private indexBuildPid: number | null = null;
  private indexBuild: Promise<void> | null = null;
  /** True while indexBuild is in flight; a second initialize() then reuses it. */
  private indexBuildRunning = false;
  /** Pending wait between lock re-checks in ensureAnalyticsIndexes; close() cuts it short. */
  private indexRetryTimer: NodeJS.Timeout | null = null;
  private indexRetryWake: (() => void) | null = null;
  private closing = false;
  private readonly mappers = new RowMappers(PostgresDialect);
  private webhookRepo!: WebhookPostgresRepository;
  private slowlogRepo!: SlowLogPostgresRepository;
  private invitationRepo!: InvitationPostgresRepository;
  private activityRepo!: ActivityPostgresRepository;
  private logCaptureGapRepo!: LogCaptureGapPostgresRepository;

  constructor(private config: PostgresAdapterConfig) {}

  async initialize(): Promise<void> {
    try {
      // Enable SSL if STORAGE_SSL_CA is set (URL or file path)
      const sslCa = process.env.STORAGE_SSL_CA;

      // Managed providers (e.g. Aiven) inject a connection string with
      // sslmode=require and present their own CA. pg treats sslmode=require as
      // verify-full and rejects that CA. Crucially, pg's ConnectionParameters
      // does Object.assign(config, parse(connectionString)), so an explicit
      // `ssl` option is OVERWRITTEN by whatever sslmode the connection string
      // carries. We therefore have to express SSL intent IN the connection
      // string, and normalize sslmode based on how we intend to verify:
      //   - CA supplied (STORAGE_SSL_CA): strip sslmode so pg does not clobber
      //     the { rejectUnauthorized: true, ca } option set below, giving
      //     full chain + hostname verification against the provided CA.
      //   - else no-verify opt-in (STORAGE_SSL_NO_VERIFY): set sslmode=no-verify
      //     (pg maps it to { rejectUnauthorized: false }), i.e. TLS without CA
      //     verification, matching Aiven's own default sslmode=require posture.
      //   - else leave the string untouched.
      let connectionString = this.config.connectionString;
      try {
        const parsed = new URL(connectionString);
        if (sslCa) {
          parsed.searchParams.delete('sslmode');
          connectionString = parsed.toString();
        } else if (isTrueFlag(process.env.STORAGE_SSL_NO_VERIFY)) {
          parsed.searchParams.set('sslmode', 'no-verify');
          connectionString = parsed.toString();
        }
      } catch {
        // Not a parseable URL (e.g. a key=value DSN); leave it unchanged.
      }

      // Issue #11: Properly type poolConfig instead of using 'any'
      const poolConfig: PoolConfig = {
        connectionString,
      };

      if (sslCa) {
        let ca: string;

        // Issue #3: Add security validation for SSL CA URLs
        // Only allow HTTPS to prevent man-in-the-middle attacks on CA certificate fetching
        if (sslCa.startsWith('http://')) {
          throw new Error(
            'Fetching SSL CA certificate over insecure HTTP is not allowed. ' +
              'Use HTTPS or provide a local file path instead.',
          );
        }

        if (sslCa.startsWith('https://')) {
          // Whitelist of trusted domains for official SSL certificate authorities
          // Only specific official certificate distribution endpoints, not general cloud storage
          const trustedDomains = [
            'truststore.pki.rds.amazonaws.com', // AWS RDS official CA bundle
            'storage.googleapis.com/cloud-sql-ca', // GCP Cloud SQL official path (must check full path)
            'dl.cacerts.digicert.com', // DigiCert CA certificates (used by Azure)
            'cacerts.digicert.com', // DigiCert CA certificates alternate
          ];

          const url = new URL(sslCa);

          // Check domain with proper boundary to prevent subdomain spoofing
          // For path-specific validation (like GCS), also check the path
          const isTrustedDomain = trustedDomains.some((domain) => {
            // Exact hostname match
            if (url.hostname === domain) {
              return true;
            }

            // Subdomain match (e.g., subdomain.trusted.com matches trusted.com)
            if (url.hostname.endsWith('.' + domain)) {
              return true;
            }

            // Special case for GCS: must have specific path prefix with trailing slash
            // This prevents /cloud-sql-ca-evil/ from matching
            if (domain === 'storage.googleapis.com/cloud-sql-ca') {
              return (
                url.hostname === 'storage.googleapis.com' &&
                url.pathname.startsWith('/cloud-sql-ca/')
              );
            }

            return false;
          });

          if (!isTrustedDomain) {
            throw new Error(
              `SSL certificate fetching blocked: ${url.hostname} is not in the trusted domains list. ` +
                `Trusted domains: ${trustedDomains.join(', ')}. ` +
                `Use a local file path or a trusted cloud provider URL.`,
            );
          }

          // Issue #8: Add telemetry/logging for SSL operations
          console.log(`Fetching SSL CA bundle from: ${sslCa}`);

          try {
            // Add timeout to fetch and prevent redirect bypass
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 10000); // 10s timeout

            const response = await fetch(sslCa, {
              signal: controller.signal,
              redirect: 'error', // Prevent redirect bypass of domain whitelist
            });
            clearTimeout(timeoutId);

            if (!response.ok) {
              throw new Error(`Failed to fetch CA bundle from ${sslCa}: ${response.status}`);
            }
            ca = await response.text();
            console.log('Successfully fetched SSL CA bundle');
          } catch (fetchError) {
            // Issue #8: Log SSL errors for debugging
            const errorMsg = fetchError instanceof Error ? fetchError.message : 'Unknown error';
            console.error(`Failed to fetch SSL CA bundle: ${errorMsg}`);
            throw new Error(`Failed to fetch SSL CA bundle from ${sslCa}: ${errorMsg}`);
          }
        } else {
          // Read from file path
          console.log(`Reading SSL CA bundle from file: ${sslCa}`);
          const fs = await import('fs');
          try {
            ca = fs.readFileSync(sslCa, 'utf8');
            console.log('Successfully loaded SSL CA bundle from file');
          } catch (fileError) {
            const errorMsg = fileError instanceof Error ? fileError.message : 'Unknown error';
            console.error(`Failed to read SSL CA file: ${errorMsg}`);
            throw new Error(`Failed to read SSL CA file ${sslCa}: ${errorMsg}`);
          }
        }

        poolConfig.ssl = {
          rejectUnauthorized: true,
          ca,
        };
      }

      this.clientConfig = { ...poolConfig };
      this.pool = new Pool(poolConfig);

      const schemaName = this.config.schema;

      if (schemaName) {
        // Validate schema name to prevent SQL injection (defense in depth)
        if (!/^[a-z_][a-z0-9_]*$/.test(schemaName)) {
          throw new Error(`Invalid schema name: ${schemaName}`);
        }

        // Create schema using initial pool (runs in public/default search_path)
        const bootstrapClient = await this.pool.connect();
        await bootstrapClient.query(`CREATE SCHEMA IF NOT EXISTS ${schemaName}`);
        bootstrapClient.release();

        // Recreate pool with search_path set on every connection
        await this.pool.end();
        this.pool = new Pool(poolConfig);
        this.pool.on('connect', (client) => {
          client.query(`SET search_path TO ${schemaName}, public`).catch((err: unknown) => {
            console.error(`Failed to set search_path for schema ${schemaName}:`, err);
          });
        });
      }

      this.webhookRepo = new WebhookPostgresRepository(this.pool, this.mappers);
      this.slowlogRepo = new SlowLogPostgresRepository(this.pool, this.mappers);
      this.invitationRepo = new InvitationPostgresRepository(this.pool);
      this.activityRepo = new ActivityPostgresRepository(this.pool);
      this.logCaptureGapRepo = new LogCaptureGapPostgresRepository(this.pool);

      // Test connection (will have correct search_path if schema is set)
      const testClient = await this.pool.connect();
      testClient.release();

      // Issue #9: Restore explanatory comments for migration order
      // Run migrations FIRST to add connection_id to existing tables.
      // This must happen before createSchema() which creates indexes on connection_id.
      //
      // All of it runs under the schema-setup lock (see acquireSchemaSetupLock):
      // createSchema's multi-statement batch is one transaction holding
      // AccessExclusive locks, and a CONCURRENTLY build of another session
      // (another replica, or this adapter's own background build) running
      // alongside it deadlocks with it. The checked-out client only holds the
      // mutex; the work itself goes through the pool.
      const lockClient = await this.pool.connect();
      try {
        const lockKey = await this.acquireSchemaSetupLock(lockClient, {
          purpose: 'schema setup',
          deadlineMs: this.config.schemaLockWaitMs ?? SCHEMA_SETUP_LOCK_DEADLINE_MS,
        });
        try {
          await this.migrateConnectionId();
          await this.createSchema();
          await this.ensurePlacementPolicies();
          await this.ensureActivityActorVia();
          if (!(await this.hasAnomalyKindColumn())) await this.addAnomalyKindColumn();
          await this.ensureOtelIngestedIndex();
          await this.migrateLogSourceKeys();
          await this.backfillMemoryProposalDiscriminators();
        } finally {
          await lockClient.query('SELECT pg_advisory_unlock($1)', [lockKey]);
        }
      } finally {
        lockClient.release();
      }

      this.ready = true;

      // Deliberately not awaited: on a large client_snapshots / acl_audit table
      // the concurrent build takes minutes and startup must not wait for it.
      // Readers that need the index check isClientSnapshotIndexReady().
      // A second initialize() on this adapter reuses the build in flight.
      if (!this.indexBuildRunning) {
        this.indexBuildRunning = true;
        this.indexBuild = this.ensureAnalyticsIndexes()
          .catch((error: unknown) => {
            // close() ending the build connection is expected, not a failure.
            if (this.closing) return;
            console.warn(
              `Building the background indexes failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          })
          .finally(() => {
            this.indexBuildRunning = false;
          });
      }

      if (schemaName) {
        console.log(`PostgreSQL initialized with schema: ${schemaName}`);
      }
    } catch (error) {
      this.ready = false;
      throw new Error(
        `Failed to initialize PostgreSQL: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  getRawDatabaseHandle(): RawDatabaseHandle {
    if (this.pool === null) {
      throw new Error('PostgreSQL storage is not initialized');
    }
    return { kind: 'postgres', pool: this.pool };
  }

  /**
   * Add connection_id column to all data tables for multi-database support.
   * This migration is idempotent and safe to run multiple times.
   */
  private async migrateConnectionId(): Promise<void> {
    if (!this.pool) return;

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
        // Add connection_id column if it doesn't exist
        await this.pool.query(`
          ALTER TABLE ${table}
          ADD COLUMN IF NOT EXISTS connection_id TEXT DEFAULT 'env-default'
        `);

        // Create index on connection_id
        await this.pool.query(`
          CREATE INDEX IF NOT EXISTS idx_${table}_connection_id
          ON ${table}(connection_id)
        `);
      } catch (error) {
        // Ignore errors - column/index might already exist in older PG versions
      }
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    // Never wait for a background index build: end its dedicated connection
    // (pg destroys the socket when a query is active). An interrupted
    // CONCURRENTLY build leaves an INVALID index, which the next startup
    // drops and rebuilds (dropInvalidIndex).
    if (this.indexRetryTimer) {
      clearTimeout(this.indexRetryTimer);
      this.indexRetryTimer = null;
    }
    const wake = this.indexRetryWake;
    this.indexRetryWake = null;
    wake?.();
    const buildClient = this.indexBuildClient;
    const buildPid = this.indexBuildPid;
    this.indexBuildClient = null;
    this.indexBuildPid = null;
    this.indexBuild = null;
    if (buildClient) {
      // Ending the connection alone leaves a running CREATE INDEX CONCURRENTLY
      // going on the server (it does not notice the closed socket until it
      // finishes), still holding its locks and blocking the next startup.
      // Cancel it first; the INVALID index it leaves is rebuilt on next start.
      if (buildPid !== null && this.pool) {
        await this.pool.query('SELECT pg_cancel_backend($1)', [buildPid]).catch(() => undefined);
      }
      await buildClient.end().catch(() => undefined);
      if (buildPid !== null && this.pool) {
        await this.waitForBackendExit(buildPid);
      }
    }
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
      this.ready = false;
    }
  }

  private async waitForBackendExit(pid: number): Promise<void> {
    const deadline = Date.now() + BACKEND_EXIT_DEADLINE_MS;
    while (this.pool && Date.now() < deadline) {
      const result = await this.pool
        .query('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [pid])
        .catch(() => null);
      if (result?.rowCount === 0) return;
      await new Promise((resolve) => setTimeout(resolve, BACKEND_EXIT_POLL_MS));
    }
  }

  isReady(): boolean {
    return this.ready && this.pool !== null;
  }

  async saveAclEntries(entries: StoredAclEntry[], connectionId: string): Promise<number> {
    if (!this.pool) {
      throw new Error('Database not initialized');
    }

    if (entries.length === 0) {
      return 0;
    }

    const values: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;

    for (const entry of entries) {
      values.push(
        `($${paramIndex}, $${paramIndex + 1}, $${paramIndex + 2}, $${paramIndex + 3}, $${paramIndex + 4}, $${paramIndex + 5}, $${paramIndex + 6}, $${paramIndex + 7}, $${paramIndex + 8}, $${paramIndex + 9}, $${paramIndex + 10}, $${paramIndex + 11}, $${paramIndex + 12})`,
      );
      params.push(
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
        connectionId,
      );
      paramIndex += 13;
    }

    const query = `
      INSERT INTO acl_audit (
        count, reason, context, object, username, age_seconds, client_info,
        timestamp_created, timestamp_last_updated, captured_at, source_host, source_port, connection_id
      ) VALUES ${values.join(', ')}
      ON CONFLICT (timestamp_created, username, object, reason, source_host, source_port, connection_id)
      DO UPDATE SET
        count = EXCLUDED.count,
        age_seconds = EXCLUDED.age_seconds,
        client_info = EXCLUDED.client_info,
        timestamp_last_updated = EXCLUDED.timestamp_last_updated,
        captured_at = EXCLUDED.captured_at
    `;

    await this.pool.query(query, params);
    return entries.length;
  }

  async getAclEntries(options: AuditQueryOptions = {}): Promise<StoredAclEntry[]> {
    if (!this.pool) {
      throw new Error('Database not initialized');
    }

    const conditions: string[] = [];
    const params: (string | number)[] = [];
    let paramIndex = 1;

    if (options.connectionId) {
      conditions.push(`connection_id = $${paramIndex++}`);
      params.push(options.connectionId);
    }

    if (options.username) {
      conditions.push(`username = $${paramIndex++}`);
      params.push(options.username);
    }

    if (options.reason) {
      conditions.push(`reason = $${paramIndex++}`);
      params.push(options.reason);
    }

    if (options.startTime) {
      conditions.push(`captured_at >= $${paramIndex++}`);
      params.push(options.startTime);
    }

    if (options.endTime) {
      conditions.push(`captured_at <= $${paramIndex++}`);
      params.push(options.endTime);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;

    const query = `
      SELECT * FROM acl_audit
      ${whereClause}
      ORDER BY captured_at DESC, id DESC
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
    `;

    params.push(limit, offset);

    const result = await this.pool.query(query, params);
    return result.rows.map((row) => this.mappers.mapAclEntryRow(row));
  }

  async getAuditStats(
    startTime?: number,
    endTime?: number,
    connectionId?: string,
  ): Promise<AuditStats> {
    if (!this.pool) {
      throw new Error('Database not initialized');
    }

    const conditions: string[] = [];
    const params: (number | string)[] = [];
    let paramIndex = 1;

    if (connectionId) {
      conditions.push(`connection_id = $${paramIndex++}`);
      params.push(connectionId);
    }

    if (startTime) {
      conditions.push(`captured_at >= $${paramIndex++}`);
      params.push(startTime);
    }

    if (endTime) {
      conditions.push(`captured_at <= $${paramIndex++}`);
      params.push(endTime);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const totalResult = await this.pool.query(
      `SELECT COUNT(*) as count FROM acl_audit ${whereClause}`,
      params,
    );

    const uniqueUsersResult = await this.pool.query(
      `SELECT COUNT(DISTINCT username) as count FROM acl_audit ${whereClause}`,
      params,
    );

    const byReasonResult = await this.pool.query(
      `SELECT reason, COUNT(*) as count FROM acl_audit ${whereClause} GROUP BY reason`,
      params,
    );

    const byUserResult = await this.pool.query(
      `SELECT username, COUNT(*) as count FROM acl_audit ${whereClause} GROUP BY username`,
      params,
    );

    const timeRangeResult = await this.pool.query(
      `SELECT MIN(captured_at) as earliest, MAX(captured_at) as latest FROM acl_audit ${whereClause}`,
      params,
    );

    const entriesByReason: Record<string, number> = {};
    for (const row of byReasonResult.rows) {
      entriesByReason[row.reason] = parseInt(row.count);
    }

    const entriesByUser: Record<string, number> = {};
    for (const row of byUserResult.rows) {
      entriesByUser[row.username] = parseInt(row.count);
    }

    const timeRange =
      timeRangeResult.rows[0].earliest !== null && timeRangeResult.rows[0].latest !== null
        ? {
            earliest: parseInt(timeRangeResult.rows[0].earliest),
            latest: parseInt(timeRangeResult.rows[0].latest),
          }
        : null;

    return {
      totalEntries: parseInt(totalResult.rows[0].count),
      uniqueUsers: parseInt(uniqueUsersResult.rows[0].count),
      entriesByReason,
      entriesByUser,
      timeRange,
    };
  }

  async pruneOldEntries(olderThanSeconds: number, connectionId?: string): Promise<number> {
    if (!this.pool) {
      throw new Error('Database not initialized');
    }

    if (connectionId) {
      return chunkedPostgresDelete(
        this.pool,
        'acl_audit',
        'captured_at < $1 AND connection_id = $2',
        [olderThanSeconds, connectionId],
      );
    }

    return chunkedPostgresDelete(this.pool, 'acl_audit', 'captured_at < $1', [olderThanSeconds]);
  }

  async saveClientSnapshot(clients: StoredClientSnapshot[], connectionId: string): Promise<number> {
    if (!this.pool) {
      throw new Error('Database not initialized');
    }

    if (clients.length === 0) {
      return 0;
    }

    const values: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;

    for (const client of clients) {
      values.push(
        `($${paramIndex}, $${paramIndex + 1}, $${paramIndex + 2}, $${paramIndex + 3}, $${paramIndex + 4}, $${paramIndex + 5}, $${paramIndex + 6}, $${paramIndex + 7}, $${paramIndex + 8}, $${paramIndex + 9}, $${paramIndex + 10}, $${paramIndex + 11}, $${paramIndex + 12}, $${paramIndex + 13}, $${paramIndex + 14}, $${paramIndex + 15}, $${paramIndex + 16}, $${paramIndex + 17}, $${paramIndex + 18}, $${paramIndex + 19})`,
      );
      params.push(
        client.clientId,
        client.addr,
        client.name || null,
        client.user || null,
        client.db,
        client.cmd || null,
        client.age,
        client.idle,
        client.flags || null,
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
        connectionId,
      );
      paramIndex += 20;
    }

    const query = `
      INSERT INTO client_snapshots (
        client_id, addr, name, user_name, db, cmd, age, idle, flags,
        sub, psub, qbuf, qbuf_free, obl, oll, omem,
        captured_at, source_host, source_port, connection_id
      ) VALUES ${values.join(', ')}
    `;

    await this.pool.query(query, params);
    return clients.length;
  }

  async getClientSnapshots(
    options: ClientSnapshotQueryOptions = {},
  ): Promise<StoredClientSnapshot[]> {
    if (!this.pool) {
      throw new Error('Database not initialized');
    }

    const conditions: string[] = [];
    const params: (string | number)[] = [];
    let paramIndex = 1;

    if (options.connectionId) {
      conditions.push(`connection_id = $${paramIndex++}`);
      params.push(options.connectionId);
    }

    if (options.clientName) {
      conditions.push(`name = $${paramIndex++}`);
      params.push(options.clientName);
    }

    if (options.user) {
      conditions.push(`user_name = $${paramIndex++}`);
      params.push(options.user);
    }

    if (options.addr) {
      if (options.addr.includes('%')) {
        conditions.push(`addr LIKE $${paramIndex++}`);
      } else {
        conditions.push(`addr = $${paramIndex++}`);
      }
      params.push(options.addr);
    }

    if (options.startTime) {
      conditions.push(`captured_at >= $${paramIndex++}`);
      params.push(options.startTime);
    }

    if (options.endTime) {
      conditions.push(`captured_at <= $${paramIndex++}`);
      params.push(options.endTime);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;

    const query = `
      SELECT * FROM client_snapshots
      ${whereClause}
      ORDER BY captured_at DESC, id DESC
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
    `;

    params.push(limit, offset);

    const result = await this.pool.query(query, params);
    return result.rows.map((row) => this.mappers.mapClientRow(row));
  }

  // One statement over idx_client_connection_captured, as in the SQLite
  // adapter: `bounded` reads the range as two index ranges around the skipped
  // captures and stops after maxRows + 1 rows, past which only a 'truncated'
  // row comes back; a connection is a (client_id, addr) and its opening, the
  // earliest opening estimate within CLIENT_REOPEN_TOLERANCE_MS of each row;
  // the second window gives each connection the name and user of its newest
  // row in the range, then the rows are grouped per capture and (name, user,
  // ip), each (client_id, addr) once, and per connection.
  async getClientCaptureSummary(
    connectionId: string,
    since: number,
    until: number,
    bounds: ClientCaptureReadBounds,
  ): Promise<ClientCaptureSummary> {
    if (!this.pool) {
      throw new Error('Database not initialized');
    }
    const result = await this.pool.query<ClientCaptureSqlRow>(
      `WITH bounded AS (
         SELECT id, captured_at, client_id, addr, age, name, user_name
           FROM client_snapshots
          WHERE connection_id = $1 AND captured_at >= $2 AND captured_at < $4 AND captured_at <= $3
            AND COALESCE(flags, '') !~ '[SM]'
         UNION ALL
         SELECT id, captured_at, client_id, addr, age, name, user_name
           FROM client_snapshots
          WHERE connection_id = $1 AND captured_at >= GREATEST($4::bigint, $5::bigint)
            AND captured_at >= $2 AND captured_at <= $3
            AND COALESCE(flags, '') !~ '[SM]'
          LIMIT $6::bigint + 1
       ), readings AS (
         SELECT id, captured_at, client_id, addr, age, name, user_name,
                MIN(captured_at - age::bigint * 1000) OVER (
                  PARTITION BY client_id, addr ORDER BY captured_at - age::bigint * 1000
                  RANGE BETWEEN ${CLIENT_REOPEN_TOLERANCE_MS}::bigint PRECEDING
                    AND ${CLIENT_REOPEN_TOLERANCE_MS}::bigint FOLLOWING
                ) AS opened_at
           FROM bounded
          WHERE (SELECT COUNT(*) FROM bounded) <= $6::bigint
       ), resolved AS (
         SELECT captured_at, client_id, addr, age, opened_at,
                FIRST_VALUE(COALESCE(name, '')) OVER w AS name,
                FIRST_VALUE(COALESCE(user_name, '')) OVER w AS user_name,
                ${PG_CLIENT_IP_EXPR} AS ip
           FROM readings
         WINDOW w AS (PARTITION BY client_id, addr, opened_at ORDER BY captured_at DESC, id DESC)
       )
       SELECT 'group' AS kind, captured_at, NULL AS client_id, NULL AS addr, name, user_name, ip,
              COUNT(DISTINCT client_id || ' ' || addr) AS count, MAX(age) AS oldest_age,
              MAX(CASE WHEN client_id ~ '^[0-9]+$' THEN client_id::bigint END) AS max_client_id,
              NULL::bigint AS opened_at
         FROM resolved
        GROUP BY captured_at, name, user_name, ip
       UNION ALL
       SELECT 'connection', MIN(captured_at), client_id, addr, name, user_name, ip,
              NULL, NULL, NULL, opened_at
         FROM resolved
        GROUP BY client_id, addr, opened_at, name, user_name, ip
       UNION ALL
       SELECT 'truncated', NULL, NULL, NULL, '', '', '', NULL, NULL, NULL, NULL
        WHERE (SELECT COUNT(*) FROM bounded) > $6::bigint`,
      [connectionId, since, until, bounds.skipFrom, bounds.skipTo, bounds.maxRows],
    );
    return clientCaptureSummaryFromSql(result.rows);
  }

  // The same two index ranges as getClientCaptureSummary, counted per capture
  // from idx_client_connection_captured alone.
  async getClientCaptureRowCounts(
    connectionId: string,
    since: number,
    until: number,
    skip: Pick<ClientCaptureReadBounds, 'skipFrom' | 'skipTo'>,
  ): Promise<ClientCaptureRowCount[]> {
    if (!this.pool) {
      throw new Error('Database not initialized');
    }
    const result = await this.pool.query(
      `SELECT captured_at, COUNT(*) AS row_count
         FROM client_snapshots
        WHERE connection_id = $1 AND captured_at >= $2 AND captured_at < $4 AND captured_at <= $3
        GROUP BY captured_at
       UNION ALL
       SELECT captured_at, COUNT(*)
         FROM client_snapshots
        WHERE connection_id = $1 AND captured_at >= GREATEST($4::bigint, $5::bigint)
          AND captured_at >= $2 AND captured_at <= $3
        GROUP BY captured_at
        ORDER BY captured_at`,
      [connectionId, since, until, skip.skipFrom, skip.skipTo],
    );
    return result.rows.map((row) => ({ capturedAt: Number(row.captured_at), rows: Number(row.row_count) }));
  }

  async getClientTimeSeries(
    startTime: number,
    endTime: number,
    bucketSizeMs: number = 60000,
    connectionId?: string,
  ): Promise<ClientTimeSeriesPoint[]> {
    if (!this.pool) {
      throw new Error('Database not initialized');
    }

    const conditions = ['captured_at >= $2', 'captured_at <= $3'];
    const params: any[] = [bucketSizeMs, startTime, endTime];

    if (connectionId) {
      conditions.push(`connection_id = $4`);
      params.push(connectionId);
    }

    const query = `
      SELECT
        (captured_at / $1 * $1) as bucket_time,
        COUNT(*) as total_connections,
        name,
        user_name,
        addr
      FROM client_snapshots
      WHERE ${conditions.join(' AND ')}
      GROUP BY bucket_time, name, user_name, addr
      ORDER BY bucket_time
    `;

    const result = await this.pool.query(query, params);

    const pointsMap = new Map<number, ClientTimeSeriesPoint>();

    for (const row of result.rows) {
      const bucketTime = parseInt(row.bucket_time);
      if (!pointsMap.has(bucketTime)) {
        pointsMap.set(bucketTime, {
          timestamp: bucketTime,
          totalConnections: 0,
          byName: {},
          byUser: {},
          byAddr: {},
        });
      }

      const point = pointsMap.get(bucketTime)!;
      point.totalConnections += parseInt(row.total_connections);

      if (row.name) {
        point.byName[row.name] = (point.byName[row.name] || 0) + 1;
      }
      if (row.user_name) {
        point.byUser[row.user_name] = (point.byUser[row.user_name] || 0) + 1;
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
    if (!this.pool) {
      throw new Error('Database not initialized');
    }

    const conditions: string[] = [];
    const params: (number | string)[] = [];
    let paramIndex = 1;

    if (connectionId) {
      conditions.push(`connection_id = $${paramIndex++}`);
      params.push(connectionId);
    }

    if (startTime) {
      conditions.push(`captured_at >= $${paramIndex++}`);
      params.push(startTime);
    }

    if (endTime) {
      conditions.push(`captured_at <= $${paramIndex++}`);
      params.push(endTime);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    // pg returns BIGINT / COUNT / SUM as strings; every numeric is parsed below.
    const [groupsResult, ipsResult] = await Promise.all([
      this.pool.query(
        `SELECT captured_at, COALESCE(user_name, '') AS user_name, COALESCE(name, '') AS name,
                COUNT(*) AS count, SUM(age) AS age_sum
           FROM client_snapshots ${whereClause}
          GROUP BY captured_at, COALESCE(user_name, ''), COALESCE(name, '')`,
        params,
      ),
      this.pool.query(
        `SELECT COUNT(DISTINCT ${PG_CLIENT_IP_EXPR}) AS count FROM client_snapshots ${whereClause}`,
        params,
      ),
    ]);

    return foldClientAnalyticsStats(
      groupsResult.rows.map((row) => ({
        capturedAt: Number(row.captured_at),
        user: row.user_name,
        name: row.name,
        count: Number(row.count),
        ageSum: Number(row.age_sum ?? 0),
      })),
      Number(ipsResult.rows[0]?.count ?? 0),
    );
  }

  async getClientConnectionHistory(
    identifier: { name?: string; user?: string; addr?: string },
    startTime?: number,
    endTime?: number,
    connectionId?: string,
  ): Promise<StoredClientSnapshot[]> {
    if (!this.pool) {
      throw new Error('Database not initialized');
    }

    const conditions: string[] = [];
    const params: (string | number)[] = [];
    let paramIndex = 1;

    if (connectionId) {
      conditions.push(`connection_id = $${paramIndex++}`);
      params.push(connectionId);
    }

    if (identifier.name) {
      conditions.push(`name = $${paramIndex++}`);
      params.push(identifier.name);
    }

    if (identifier.user) {
      conditions.push(`user_name = $${paramIndex++}`);
      params.push(identifier.user);
    }

    if (identifier.addr) {
      conditions.push(`addr = $${paramIndex++}`);
      params.push(identifier.addr);
    }

    if (startTime) {
      conditions.push(`captured_at >= $${paramIndex++}`);
      params.push(startTime);
    }

    if (endTime) {
      conditions.push(`captured_at <= $${paramIndex++}`);
      params.push(endTime);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const query = `
      SELECT * FROM client_snapshots
      ${whereClause}
      ORDER BY captured_at ASC
    `;

    const result = await this.pool.query(query, params);
    return result.rows.map((row) => this.mappers.mapClientRow(row));
  }

  async pruneOldClientSnapshots(
    olderThanTimestamp: number,
    connectionId?: string,
  ): Promise<number> {
    if (!this.pool) {
      throw new Error('Database not initialized');
    }

    if (connectionId) {
      return chunkedPostgresDelete(
        this.pool,
        'client_snapshots',
        'captured_at < $1 AND connection_id = $2',
        [olderThanTimestamp, connectionId],
      );
    }

    return chunkedPostgresDelete(this.pool, 'client_snapshots', 'captured_at < $1', [
      olderThanTimestamp,
    ]);
  }

  async getClientSnapshotBounds(
    connectionId: string,
  ): Promise<{ earliest: number; latest: number } | null> {
    if (!this.pool) {
      throw new Error('Database not initialized');
    }
    const result = await this.pool.query(
      `SELECT MIN(captured_at) AS earliest, MAX(captured_at) AS latest
         FROM client_snapshots WHERE connection_id = $1`,
      [connectionId],
    );
    const row = result.rows[0];
    if (!row || row.earliest === null || row.latest === null) {
      return null;
    }
    return { earliest: Number(row.earliest), latest: Number(row.latest) };
  }

  async getClientSnapshotNextCapturedAt(
    connectionId: string,
    afterExclusive: number,
  ): Promise<number | null> {
    if (!this.pool) {
      throw new Error('Database not initialized');
    }
    // MIN over a (connection_id, captured_at) range: an index-only probe of idx_client_connection_captured.
    const result = await this.pool.query(
      `SELECT MIN(captured_at) AS next FROM client_snapshots WHERE connection_id = $1 AND captured_at > $2`,
      [connectionId, afterExclusive],
    );
    const next = result.rows[0]?.next;
    return next === null || next === undefined ? null : Number(next);
  }

  async getClientSnapshotGroups(
    connectionId: string,
    startExclusive: number,
    endInclusive: number,
  ): Promise<ClientSnapshotGroupRow[]> {
    if (!this.pool) {
      throw new Error('Database not initialized');
    }
    // Ties within one captured_at are ordered byte-wise (COLLATE "C") so the
    // order matches SQLite's BINARY collation and the memory adapter.
    const result = await this.pool.query(
      `SELECT * FROM (
         SELECT captured_at, COALESCE(name, '') AS name, COALESCE(user_name, '') AS user_name,
                ${PG_CLIENT_IP_EXPR} AS ip, COUNT(*) AS count, SUM(age) AS age_sum
           FROM client_snapshots
          WHERE connection_id = $1 AND captured_at > $2 AND captured_at <= $3
          GROUP BY captured_at, COALESCE(name, ''), COALESCE(user_name, ''), ${PG_CLIENT_IP_EXPR}
       ) g
       ORDER BY captured_at ASC, name COLLATE "C", user_name COLLATE "C", ip COLLATE "C"`,
      [connectionId, startExclusive, endInclusive],
    );
    return result.rows.map((row) => ({
      capturedAt: Number(row.captured_at),
      name: row.name,
      user: row.user_name,
      ip: row.ip,
      count: Number(row.count),
      ageSum: Number(row.age_sum ?? 0),
    }));
  }

  async upsertClientAnalyticsRollups(rollups: ClientAnalyticsRollup[]): Promise<void> {
    if (!this.pool) {
      throw new Error('Database not initialized');
    }
    if (rollups.length === 0) {
      return;
    }
    // A multi-row ON CONFLICT DO UPDATE rejects two rows with the same key, so
    // keep the last occurrence of each key (what a row-by-row upsert would leave).
    const unique = new Map<string, ClientAnalyticsRollup>();
    for (const rollup of rollups) {
      unique.set(`${rollup.connectionId}:${rollup.bucketStart}`, rollup);
    }
    const rows = Array.from(unique.values());
    const COLUMNS = 14;
    const CHUNK = 1000; // 14k params per statement, well under pg's 65535 limit
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      for (let offset = 0; offset < rows.length; offset += CHUNK) {
        const chunk = rows.slice(offset, offset + CHUNK);
        const values: string[] = [];
        const params: unknown[] = [];
        chunk.forEach((r, i) => {
          const b = i * COLUMNS;
          values.push(
            `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7}, $${b + 8}, $${b + 9}, ` +
              `$${b + 10}::jsonb, $${b + 11}::jsonb, $${b + 12}::jsonb, $${b + 13}::jsonb, $${b + 14})`,
          );
          // JSON is stringified explicitly: pg would serialise a JS array
          // (ips) as a Postgres array literal, not JSON.
          params.push(
            r.connectionId,
            r.bucketStart,
            r.firstCapturedAt,
            r.lastCapturedAt,
            r.batchCount,
            r.rowCount,
            r.lastConnections,
            r.peakConnections,
            r.peakCapturedAt,
            JSON.stringify(r.byName),
            JSON.stringify(r.byUser),
            JSON.stringify(r.byUserAndName),
            JSON.stringify(r.ips),
            r.updatedAt,
          );
        });
        await client.query(
          `INSERT INTO client_analytics_rollups (
             connection_id, bucket_start, first_captured_at, last_captured_at, batch_count, row_count,
             last_connections, peak_connections, peak_captured_at, by_name, by_user, by_user_name, ips,
             updated_at
           ) VALUES ${values.join(', ')}
           ON CONFLICT (connection_id, bucket_start) DO UPDATE SET
             first_captured_at = EXCLUDED.first_captured_at,
             last_captured_at = EXCLUDED.last_captured_at,
             batch_count = EXCLUDED.batch_count,
             row_count = EXCLUDED.row_count,
             last_connections = EXCLUDED.last_connections,
             peak_connections = EXCLUDED.peak_connections,
             peak_captured_at = EXCLUDED.peak_captured_at,
             by_name = EXCLUDED.by_name,
             by_user = EXCLUDED.by_user,
             by_user_name = EXCLUDED.by_user_name,
             ips = EXCLUDED.ips,
             updated_at = EXCLUDED.updated_at`,
          params,
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async getClientAnalyticsRollups(
    startBucket: number,
    endBucket: number,
    connectionId?: string,
  ): Promise<ClientAnalyticsRollup[]> {
    if (!this.pool) {
      throw new Error('Database not initialized');
    }
    const params: (string | number)[] = [startBucket, endBucket];
    let where = 'bucket_start >= $1 AND bucket_start <= $2';
    if (connectionId) {
      where += ' AND connection_id = $3';
      params.push(connectionId);
    }
    const result = await this.pool.query(
      `SELECT * FROM client_analytics_rollups WHERE ${where}
        ORDER BY bucket_start ASC, connection_id COLLATE "C" ASC`,
      params,
    );
    return result.rows.map((row) => mapClientAnalyticsRollupRow(row, PostgresDialect));
  }

  async getClientAnalyticsRollupWatermark(connectionId: string): Promise<number | null> {
    if (!this.pool) {
      throw new Error('Database not initialized');
    }
    const result = await this.pool.query(
      'SELECT MAX(last_captured_at) AS v FROM client_analytics_rollups WHERE connection_id = $1',
      [connectionId],
    );
    const v = result.rows[0]?.v;
    return v === null || v === undefined ? null : Number(v);
  }

  async getClientAnalyticsRollupFloor(connectionId: string): Promise<number | null> {
    if (!this.pool) {
      throw new Error('Database not initialized');
    }
    const result = await this.pool.query(
      'SELECT MIN(bucket_start) AS v FROM client_analytics_rollups WHERE connection_id = $1',
      [connectionId],
    );
    const v = result.rows[0]?.v;
    return v === null || v === undefined ? null : Number(v);
  }

  async getClientAnalyticsRollupPeak(
    connectionId: string,
    sinceBucket: number,
  ): Promise<{ peak: number; capturedAt: number } | null> {
    if (!this.pool) {
      throw new Error('Database not initialized');
    }
    const result = await this.pool.query(
      `SELECT peak_connections, peak_captured_at FROM client_analytics_rollups
        WHERE connection_id = $1 AND bucket_start >= $2
        ORDER BY peak_connections DESC, peak_captured_at ASC
        LIMIT 1`,
      [connectionId, sinceBucket],
    );
    const row = result.rows[0];
    return row
      ? { peak: Number(row.peak_connections), capturedAt: Number(row.peak_captured_at) }
      : null;
  }

  async pruneOldClientAnalyticsRollups(
    olderThanBucketStart: number,
    connectionId?: string,
  ): Promise<number> {
    if (!this.pool) {
      throw new Error('Database not initialized');
    }
    if (connectionId) {
      return chunkedPostgresDelete(
        this.pool,
        'client_analytics_rollups',
        'bucket_start < $1 AND connection_id = $2',
        [olderThanBucketStart, connectionId],
      );
    }
    return chunkedPostgresDelete(this.pool, 'client_analytics_rollups', 'bucket_start < $1', [
      olderThanBucketStart,
    ]);
  }

  async isClientSnapshotIndexReady(): Promise<boolean> {
    if (!this.pool) {
      return false;
    }
    return this.isIndexValid(this.pool, 'idx_client_connection_captured', 'client_snapshots');
  }

  /** Whether `indexName` exists on `tableName` and is VALID (a usable, finished build). */
  private async isIndexValid(
    queryable: Pick<ClientBase, 'query'>,
    indexName: string,
    tableName: string,
  ): Promise<boolean> {
    // Resolved through the table itself (search_path), so a per-tenant schema
    // never reads another schema's index of the same name.
    const result = await queryable.query(
      `SELECT i.indisvalid AS valid
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
        WHERE i.indrelid = $1::regclass
          AND c.relname = $2`,
      [tableName, indexName],
    );
    return result.rows[0]?.valid === true;
  }

  /**
   * Key pending proposals written before `target_discriminator` existed.
   *
   * Runs in JS rather than SQL because the discriminator is one shared function
   * — expressing it twice is how the two would drift. Tolerates a unique
   * violation per row: a database that already holds duplicate pending rows for
   * one target cannot have all of them keyed, so the first keeps the
   * discriminator and the rest stay NULL, outside the partial index.
   */
  private async hasAnomalyKindColumn(): Promise<boolean> {
    if (!this.pool) return false;
    const { rows } = await this.pool.query(
      `SELECT 1 FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'anomaly_events' AND column_name = 'kind'`,
    );
    return rows.length > 0;
  }

  private async addAnomalyKindColumn(): Promise<void> {
    if (!this.pool) return;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('ALTER TABLE anomaly_events ADD COLUMN IF NOT EXISTS kind TEXT');
      for (const sql of POSTGRES_LEGACY_ANOMALY_BACKFILL) {
        await client.query(sql);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async backfillMemoryProposalDiscriminators(): Promise<void> {
    if (!this.pool) {
      return;
    }
    const { rows } = await this.pool.query(
      `SELECT id, proposal_payload FROM memory_proposals
       WHERE status = 'pending' AND target_discriminator IS NULL`,
    );
    let skipped = 0;
    for (const row of rows as { id: string; proposal_payload: unknown }[]) {
      // Parsed, not cast. A malformed legacy payload such as `{}` falls
      // through to the scope branch and takes the key a genuine empty-scope
      // target needs, leaving the valid row unkeyed and unguarded.
      // pg already JSON.parses jsonb, so a column holding a scalar string comes
      // back as a plain string — and JSON.parse on that throws. Outside a
      // guard that rejection escapes initialize() and the process will not
      // start, so the parse is contained the same way sqlite's is.
      const parsed = MemoryForgetPayloadSchema.safeParse(
        (() => {
          if (typeof row.proposal_payload !== 'string') {
            return row.proposal_payload;
          }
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
        await this.pool.query(
          `UPDATE memory_proposals SET target_discriminator = $1 WHERE id = $2`,
          [memoryForgetTargetDiscriminator(parsed.data), row.id],
        );
      } catch {
        skipped++;
      }
    }
    if (skipped > 0) {
      console.warn(
        `[postgres] ${skipped} pending memory proposal(s) left unkeyed during backfill — ` +
          `already duplicates of another pending row, or an unparseable payload.`,
      );
    }
  }

  private async ensureActivityActorVia(): Promise<void> {
    if (!this.pool) return;
    const unvalidated = await this.inTransaction(async (client) => {
      const checks = await client.query(
        `SELECT quote_ident(c.conname) AS name, c.convalidated AS validated,
           pg_get_constraintdef(c.oid) AS def
         FROM pg_constraint c
         JOIN pg_class t ON c.conrelid = t.oid
         JOIN pg_namespace n ON n.oid = t.relnamespace
         WHERE t.relname = 'activity_events' AND n.nspname = current_schema() AND c.contype = 'c'`,
      );
      const viaChecks = checks.rows.filter((row) => String(row.def).includes('actor_via'));
      const current = viaChecks.find((row) => String(row.def).includes("'anonymous'"));
      if (current) return current.validated ? null : String(current.name);
      for (const row of viaChecks) {
        await client.query(`ALTER TABLE activity_events DROP CONSTRAINT ${row.name}`);
      }
      await client.query(
        `ALTER TABLE activity_events ADD CONSTRAINT activity_events_actor_via_check
         CHECK (actor_via IN ('session', 'token', 'cli', 'system', 'anonymous')) NOT VALID`,
      );
      return 'activity_events_actor_via_check';
    });
    if (unvalidated !== null) {
      await this.pool.query(`ALTER TABLE activity_events VALIDATE CONSTRAINT ${unvalidated}`);
    }
  }

  private async inTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    if (!this.pool) throw new Error('Database not initialized');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async ensurePlacementPolicies(): Promise<void> {
    if (!this.pool) return;
    await this.inTransaction(async (client) => {
      const existed = await client.query(
        `SELECT 1 FROM information_schema.tables
         WHERE table_schema = current_schema() AND table_name = 'placement_policies'`,
      );
      await client.query(`
        CREATE TABLE IF NOT EXISTS placement_policies (
          connection_id TEXT PRIMARY KEY,
          mode TEXT NOT NULL,
          policy TEXT,
          version INTEGER NOT NULL DEFAULT 0,
          updated_at BIGINT NOT NULL,
          paused_at BIGINT,
          auto_opt_in TEXT,
          auto_drop TEXT
        )
      `);
      await client.query(`
        ALTER TABLE placement_policies
          ADD COLUMN IF NOT EXISTS policy TEXT,
          ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 0,
          ADD COLUMN IF NOT EXISTS paused_at BIGINT,
          ADD COLUMN IF NOT EXISTS auto_opt_in TEXT,
          ADD COLUMN IF NOT EXISTS auto_drop TEXT
      `);
      if (existed.rowCount === 0) {
        await client.query(
          `INSERT INTO placement_policies (connection_id, mode, updated_at)
           SELECT id, 'recommend', $1 FROM connections WHERE membership IS NULL
           ON CONFLICT (connection_id) DO NOTHING`,
          [Date.now()],
        );
      }
    });
  }

  private async createSchema(): Promise<void> {
    if (!this.pool) {
      return;
    }

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS acl_audit (
        id SERIAL PRIMARY KEY,
        count INTEGER NOT NULL,
        reason TEXT NOT NULL,
        context TEXT NOT NULL,
        object TEXT NOT NULL,
        username TEXT NOT NULL,
        age_seconds DOUBLE PRECISION NOT NULL,
        client_info TEXT NOT NULL,
        timestamp_created BIGINT NOT NULL,
        timestamp_last_updated BIGINT NOT NULL,
        captured_at BIGINT NOT NULL,
        source_host TEXT NOT NULL,
        source_port INTEGER NOT NULL,
        connection_id TEXT NOT NULL DEFAULT 'env-default',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(timestamp_created, username, object, reason, source_host, source_port, connection_id)
      );

      CREATE INDEX IF NOT EXISTS idx_acl_username ON acl_audit(username);
      CREATE INDEX IF NOT EXISTS idx_acl_reason ON acl_audit(reason);
      CREATE INDEX IF NOT EXISTS idx_acl_captured_at ON acl_audit(captured_at);
      CREATE INDEX IF NOT EXISTS idx_acl_timestamp_created ON acl_audit(timestamp_created);
      CREATE INDEX IF NOT EXISTS idx_acl_connection_id ON acl_audit(connection_id);

      -- Add unique constraint if missing (for tables created before this constraint was added)
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'acl_audit_timestamp_created_username_object_reason_source__key'
        ) THEN
          -- Remove duplicates first (keep the one with highest id)
          DELETE FROM acl_audit a USING acl_audit b
          WHERE a.id < b.id
            AND a.timestamp_created = b.timestamp_created
            AND a.username = b.username
            AND a.object = b.object
            AND a.reason = b.reason
            AND a.source_host = b.source_host
            AND a.source_port = b.source_port
            AND a.connection_id = b.connection_id;

          ALTER TABLE acl_audit
          ADD CONSTRAINT acl_audit_timestamp_created_username_object_reason_source__key
          UNIQUE (timestamp_created, username, object, reason, source_host, source_port, connection_id);
        END IF;
      EXCEPTION WHEN duplicate_object THEN
        -- Constraint already exists, ignore
      END $$;

      CREATE TABLE IF NOT EXISTS client_snapshots (
        id SERIAL PRIMARY KEY,
        client_id TEXT NOT NULL,
        addr TEXT NOT NULL,
        name TEXT,
        user_name TEXT,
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
        captured_at BIGINT NOT NULL,
        source_host TEXT NOT NULL,
        source_port INTEGER NOT NULL,
        connection_id TEXT NOT NULL DEFAULT 'env-default'
      );

      CREATE INDEX IF NOT EXISTS idx_client_captured_at ON client_snapshots(captured_at);
      CREATE INDEX IF NOT EXISTS idx_client_name ON client_snapshots(name);
      CREATE INDEX IF NOT EXISTS idx_client_user ON client_snapshots(user_name);
      CREATE INDEX IF NOT EXISTS idx_client_addr ON client_snapshots(addr);
      CREATE INDEX IF NOT EXISTS idx_client_idle ON client_snapshots(idle) WHERE idle > 300;
      CREATE INDEX IF NOT EXISTS idx_client_qbuf ON client_snapshots(qbuf) WHERE qbuf > 1000000;
      CREATE INDEX IF NOT EXISTS idx_client_omem ON client_snapshots(omem) WHERE omem > 10000000;
      CREATE INDEX IF NOT EXISTS idx_client_cmd ON client_snapshots(cmd);
      CREATE INDEX IF NOT EXISTS idx_client_captured_at_cmd ON client_snapshots(captured_at, cmd);
      CREATE INDEX IF NOT EXISTS idx_client_connection_id ON client_snapshots(connection_id);
      -- idx_client_connection_captured (and idx_acl_connection_captured) are
      -- built separately, CONCURRENTLY, after startup — see
      -- ensureAnalyticsIndexes(). These tables reach tens of millions of rows.

      -- One row per connection per fixed 5-minute bucket, folded from
      -- client_snapshots by the background rollup aggregator.
      CREATE TABLE IF NOT EXISTS client_analytics_rollups (
        connection_id TEXT NOT NULL,
        bucket_start BIGINT NOT NULL,
        first_captured_at BIGINT NOT NULL,
        last_captured_at BIGINT NOT NULL,
        batch_count INTEGER NOT NULL,
        row_count INTEGER NOT NULL,
        last_connections INTEGER NOT NULL,
        peak_connections INTEGER NOT NULL,
        peak_captured_at BIGINT NOT NULL,
        by_name JSONB NOT NULL,
        by_user JSONB NOT NULL,
        by_user_name JSONB NOT NULL,
        ips JSONB NOT NULL,
        updated_at BIGINT NOT NULL,
        PRIMARY KEY (connection_id, bucket_start)
      );
      CREATE INDEX IF NOT EXISTS idx_client_rollups_bucket ON client_analytics_rollups(bucket_start);

      -- Anomaly Events Table
      CREATE TABLE IF NOT EXISTS anomaly_events (
        id UUID PRIMARY KEY,
        timestamp BIGINT NOT NULL,
        metric_type VARCHAR(50) NOT NULL,
        anomaly_type VARCHAR(20) NOT NULL,
        severity VARCHAR(20) NOT NULL,
        value DOUBLE PRECISION NOT NULL,
        baseline DOUBLE PRECISION NOT NULL,
        std_dev DOUBLE PRECISION NOT NULL,
        z_score DOUBLE PRECISION NOT NULL,
        threshold DOUBLE PRECISION NOT NULL,
        message TEXT NOT NULL,
        correlation_id UUID,
        related_metrics TEXT[],
        resolved BOOLEAN DEFAULT FALSE,
        resolved_at BIGINT,
        duration_ms BIGINT,
        source_host VARCHAR(255),
        source_port INTEGER,
        connection_id TEXT NOT NULL DEFAULT 'env-default',
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      ALTER TABLE anomaly_events ADD COLUMN IF NOT EXISTS replica_addr TEXT;
      ALTER TABLE anomaly_events ADD COLUMN IF NOT EXISTS node_addr TEXT;
      ALTER TABLE anomaly_events ADD COLUMN IF NOT EXISTS node TEXT;
      ALTER TABLE anomaly_events ADD COLUMN IF NOT EXISTS dedupe_key TEXT;
      ALTER TABLE anomaly_events ADD COLUMN IF NOT EXISTS commands TEXT[];
      ALTER TABLE anomaly_events ADD COLUMN IF NOT EXISTS event_sequence BIGINT;
      ALTER TABLE anomaly_events ADD COLUMN IF NOT EXISTS retry_trigger TEXT;
      ALTER TABLE anomaly_events ADD COLUMN IF NOT EXISTS fleet_episode_id TEXT;
      ALTER TABLE anomaly_events ADD COLUMN IF NOT EXISTS cluster_wide BOOLEAN;
      ALTER TABLE anomaly_events ADD COLUMN IF NOT EXISTS affected_connections INTEGER;
      ALTER TABLE anomaly_events ADD COLUMN IF NOT EXISTS scope_connections INTEGER;
      ALTER TABLE anomaly_events ADD COLUMN IF NOT EXISTS fleet_joined_late BOOLEAN;
      CREATE INDEX IF NOT EXISTS idx_anomaly_events_fleet_episode ON anomaly_events(fleet_episode_id);

      CREATE INDEX IF NOT EXISTS idx_anomaly_events_timestamp ON anomaly_events(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_anomaly_events_severity ON anomaly_events(severity, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_anomaly_events_metric ON anomaly_events(metric_type, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_anomaly_events_correlation ON anomaly_events(correlation_id);
      CREATE INDEX IF NOT EXISTS idx_anomaly_events_unresolved ON anomaly_events(resolved, timestamp DESC) WHERE NOT resolved;
      CREATE INDEX IF NOT EXISTS idx_anomaly_events_connection_id ON anomaly_events(connection_id);
      CREATE INDEX IF NOT EXISTS idx_anomaly_events_created_at ON anomaly_events(created_at);

      CREATE OR REPLACE FUNCTION anomaly_event_node_id(raw TEXT) RETURNS TEXT
      LANGUAGE plpgsql IMMUTABLE STRICT AS $node_id$
      DECLARE
        parsed JSONB;
      BEGIN
        parsed := raw::jsonb;
        IF jsonb_typeof(parsed) = 'object'
          AND jsonb_typeof(parsed -> 'nodeId') = 'string'
          AND jsonb_typeof(parsed -> 'address') = 'string' THEN
          RETURN parsed ->> 'nodeId';
        END IF;
        RETURN NULL;
      EXCEPTION WHEN data_exception THEN
        RETURN NULL;
      END $node_id$;

      -- Bulk-Delete Audit Table (one row per execute run of the SCANDEL-style tool)
      CREATE TABLE IF NOT EXISTS bulk_delete_audits (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        timestamp BIGINT NOT NULL,
        completed_at BIGINT,
        status VARCHAR(20) NOT NULL,
        match_pattern TEXT NOT NULL,
        type_filter VARCHAR(50),
        scope VARCHAR(20) NOT NULL,
        matched BIGINT NOT NULL DEFAULT 0,
        deleted BIGINT NOT NULL DEFAULT 0,
        batches INTEGER NOT NULL DEFAULT 0,
        nodes INTEGER NOT NULL DEFAULT 0,
        truncated BOOLEAN NOT NULL DEFAULT FALSE,
        skipped_nodes TEXT[],
        error TEXT,
        source_host VARCHAR(255),
        source_port INTEGER,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_bulk_delete_audits_connection ON bulk_delete_audits(connection_id, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_bulk_delete_audits_timestamp ON bulk_delete_audits(timestamp DESC);

      -- Correlated Anomaly Groups Table
      CREATE TABLE IF NOT EXISTS correlated_anomaly_groups (
        correlation_id UUID PRIMARY KEY,
        timestamp BIGINT NOT NULL,
        pattern VARCHAR(50) NOT NULL,
        severity VARCHAR(20) NOT NULL,
        diagnosis TEXT NOT NULL,
        recommendations TEXT[],
        anomaly_count INTEGER NOT NULL,
        metric_types TEXT[],
        source_host VARCHAR(255),
        source_port INTEGER,
        connection_id TEXT NOT NULL DEFAULT 'env-default',
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      ALTER TABLE correlated_anomaly_groups ADD COLUMN IF NOT EXISTS anomaly_ids TEXT[];
      CREATE TABLE IF NOT EXISTS incident_boundaries (
        scope_id TEXT NOT NULL,
        started_at BIGINT NOT NULL,
        anomaly_id TEXT NOT NULL,
        PRIMARY KEY (scope_id, started_at, anomaly_id)
      );
      CREATE INDEX IF NOT EXISTS idx_incident_boundaries_started_at ON incident_boundaries(started_at);

      ALTER TABLE correlated_anomaly_groups ADD COLUMN IF NOT EXISTS scope_id TEXT;
      ALTER TABLE anomaly_events ADD COLUMN IF NOT EXISTS scope_id TEXT;

      CREATE INDEX IF NOT EXISTS idx_correlated_groups_timestamp ON correlated_anomaly_groups(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_correlated_groups_pattern ON correlated_anomaly_groups(pattern, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_correlated_groups_severity ON correlated_anomaly_groups(severity, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_correlated_groups_connection_id ON correlated_anomaly_groups(connection_id);

      CREATE TABLE IF NOT EXISTS key_pattern_snapshots (
        id UUID PRIMARY KEY,
        timestamp BIGINT NOT NULL,
        pattern TEXT NOT NULL,
        key_count INTEGER NOT NULL,
        sampled_key_count INTEGER NOT NULL,
        keys_with_ttl INTEGER NOT NULL,
        keys_expiring_soon INTEGER NOT NULL,
        total_memory_bytes BIGINT NOT NULL,
        avg_memory_bytes INTEGER NOT NULL,
        max_memory_bytes INTEGER NOT NULL,
        avg_access_frequency DOUBLE PRECISION,
        hot_key_count INTEGER,
        cold_key_count INTEGER,
        avg_idle_time_seconds DOUBLE PRECISION,
        stale_key_count INTEGER,
        avg_ttl_seconds INTEGER,
        min_ttl_seconds INTEGER,
        max_ttl_seconds INTEGER,
        connection_id TEXT NOT NULL DEFAULT 'env-default',
        db INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      ALTER TABLE key_pattern_snapshots ADD COLUMN IF NOT EXISTS db INTEGER NOT NULL DEFAULT 0;

      CREATE INDEX IF NOT EXISTS idx_kps_timestamp ON key_pattern_snapshots(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_kps_pattern ON key_pattern_snapshots(pattern, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_kps_pattern_timestamp ON key_pattern_snapshots(pattern, timestamp);
      CREATE INDEX IF NOT EXISTS idx_kps_connection_id ON key_pattern_snapshots(connection_id);
      DROP INDEX IF EXISTS idx_kps_connection_db;
      CREATE INDEX IF NOT EXISTS idx_kps_connection_db_ts ON key_pattern_snapshots(connection_id, db, timestamp DESC, pattern ASC);

      CREATE TABLE IF NOT EXISTS hot_key_stats (
        id UUID PRIMARY KEY,
        key_name TEXT NOT NULL,
        connection_id TEXT NOT NULL DEFAULT 'env-default',
        captured_at BIGINT NOT NULL,
        signal_type TEXT NOT NULL,
        freq_score INTEGER,
        idle_seconds INTEGER,
        memory_bytes BIGINT,
        cardinality BIGINT,
        key_type TEXT,
        ttl INTEGER,
        rank INTEGER NOT NULL,
        db INTEGER NOT NULL DEFAULT 0
      );
      ALTER TABLE hot_key_stats ADD COLUMN IF NOT EXISTS cardinality BIGINT;
      ALTER TABLE hot_key_stats ADD COLUMN IF NOT EXISTS key_type TEXT;
      ALTER TABLE hot_key_stats ADD COLUMN IF NOT EXISTS db INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX IF NOT EXISTS idx_hot_key_captured_at_global
        ON hot_key_stats(captured_at);

      CREATE INDEX IF NOT EXISTS idx_hks_connection_captured
        ON hot_key_stats(connection_id, captured_at DESC);

      CREATE TABLE IF NOT EXISTS app_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        audit_poll_interval_ms INTEGER NOT NULL DEFAULT 60000,
        client_analytics_poll_interval_ms INTEGER NOT NULL DEFAULT 60000,
        anomaly_poll_interval_ms INTEGER NOT NULL DEFAULT 1000,
        anomaly_cache_ttl_ms INTEGER NOT NULL DEFAULT 3600000,
        anomaly_prometheus_interval_ms INTEGER NOT NULL DEFAULT 30000,
        throughput_forecasting_enabled BOOLEAN NOT NULL DEFAULT true,
        throughput_forecasting_default_rolling_window_ms INTEGER NOT NULL DEFAULT 21600000,
        throughput_forecasting_default_alert_threshold_ms INTEGER NOT NULL DEFAULT 7200000,
        inference_sla_config JSONB NOT NULL DEFAULT '{}'::JSONB,
        anomaly_detector_config JSONB NOT NULL DEFAULT '{}'::JSONB,
        local_retention_days INTEGER,
        updated_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT,
        created_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
      );

      -- Migration: add throughput-forecasting columns if they don't exist
      ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS throughput_forecasting_enabled BOOLEAN NOT NULL DEFAULT true;
      ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS throughput_forecasting_default_rolling_window_ms INTEGER NOT NULL DEFAULT 21600000;
      ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS throughput_forecasting_default_alert_threshold_ms INTEGER NOT NULL DEFAULT 7200000;
      ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS inference_sla_config JSONB NOT NULL DEFAULT '{}'::JSONB;
      ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS anomaly_detector_config JSONB NOT NULL DEFAULT '{}'::JSONB;
      ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS local_retention_days INTEGER;

      CREATE TABLE IF NOT EXISTS metric_forecast_settings (
        connection_id TEXT NOT NULL,
        metric_kind TEXT NOT NULL,
        enabled BOOLEAN NOT NULL DEFAULT true,
        ceiling DOUBLE PRECISION,
        rolling_window_ms INTEGER NOT NULL DEFAULT 21600000,
        alert_threshold_ms INTEGER NOT NULL DEFAULT 7200000,
        updated_at BIGINT NOT NULL,
        PRIMARY KEY (connection_id, metric_kind)
      );

      CREATE TABLE IF NOT EXISTS scaling_readiness_scores (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        timestamp BIGINT NOT NULL,
        score INTEGER NOT NULL,
        band TEXT NOT NULL,
        binding_dimension TEXT,
        dimensions JSONB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_scaling_readiness_conn_ts
        ON scaling_readiness_scores(connection_id, timestamp);
      CREATE INDEX IF NOT EXISTS idx_scaling_readiness_ts
        ON scaling_readiness_scores(timestamp);

      CREATE TABLE IF NOT EXISTS scaling_readiness_settings (
        connection_id TEXT PRIMARY KEY,
        alert_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        alert_threshold INTEGER NOT NULL DEFAULT 40,
        updated_at BIGINT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kv_cache_engines (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        name TEXT NOT NULL,
        source TEXT NOT NULL,
        scrape_url TEXT,
        scrape_auth_header TEXT,
        scrape_auth_encrypted BOOLEAN NOT NULL DEFAULT FALSE,
        otlp_engine_id TEXT,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        created_at BIGINT NOT NULL,
        last_seen_at BIGINT,
        last_error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_kv_cache_engines_conn ON kv_cache_engines(connection_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_kv_cache_engines_otlp ON kv_cache_engines(otlp_engine_id);

      CREATE TABLE IF NOT EXISTS kv_cache_engine_samples (
        id BIGSERIAL PRIMARY KEY,
        engine_id TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        model_name TEXT NOT NULL,
        timestamp BIGINT NOT NULL,
        requested_tokens DOUBLE PRECISION NOT NULL,
        hit_tokens DOUBLE PRECISION NOT NULL,
        lookup_tokens DOUBLE PRECISION NOT NULL,
        lookup_hits DOUBLE PRECISION NOT NULL,
        remote_read_bytes DOUBLE PRECISION NOT NULL,
        remote_write_bytes DOUBLE PRECISION NOT NULL,
        remote_read_requests DOUBLE PRECISION NOT NULL,
        remote_write_requests DOUBLE PRECISION NOT NULL,
        remote_ping_errors DOUBLE PRECISION NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_kv_cache_samples_conn_ts ON kv_cache_engine_samples(connection_id, timestamp);
      CREATE INDEX IF NOT EXISTS idx_kv_cache_samples_engine_ts ON kv_cache_engine_samples(engine_id, timestamp);
      CREATE INDEX IF NOT EXISTS idx_kv_cache_samples_ts ON kv_cache_engine_samples(timestamp);

      CREATE TABLE IF NOT EXISTS kv_cache_footprint_snapshots (
        id BIGSERIAL PRIMARY KEY,
        connection_id TEXT NOT NULL,
        timestamp BIGINT NOT NULL,
        detected BOOLEAN NOT NULL,
        layout TEXT,
        scanned_keys BIGINT NOT NULL,
        matched_keys BIGINT NOT NULL,
        sampled_keys BIGINT NOT NULL,
        scan_complete BOOLEAN NOT NULL,
        primaries_scanned INTEGER NOT NULL DEFAULT 1,
        primaries_total INTEGER,
        chunks_est DOUBLE PRECISION NOT NULL,
        bytes_est DOUBLE PRECISION,
        used_memory DOUBLE PRECISION NOT NULL,
        maxmemory DOUBLE PRECISION NOT NULL,
        maxmemory_policy TEXT NOT NULL,
        lmcache_memory_share DOUBLE PRECISION,
        no_ttl_ratio DOUBLE PRECISION,
        orphan_ratio DOUBLE PRECISION,
        evicted_keys_delta DOUBLE PRECISION,
        evicted_keys_interval_ms BIGINT,
        other_dbs JSONB NOT NULL,
        per_model JSONB NOT NULL
      );
      ALTER TABLE kv_cache_footprint_snapshots ADD COLUMN IF NOT EXISTS primaries_scanned INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE kv_cache_footprint_snapshots ADD COLUMN IF NOT EXISTS primaries_total INTEGER;
      ALTER TABLE kv_cache_footprint_snapshots ADD COLUMN IF NOT EXISTS evicted_keys_interval_ms BIGINT;
      CREATE INDEX IF NOT EXISTS idx_kv_cache_footprint_conn_ts ON kv_cache_footprint_snapshots(connection_id, timestamp);
      CREATE INDEX IF NOT EXISTS idx_kv_cache_footprint_ts ON kv_cache_footprint_snapshots(timestamp);

      CREATE TABLE IF NOT EXISTS kv_cache_settings (
        connection_id TEXT PRIMARY KEY,
        hit_rate_alert_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        hit_rate_threshold DOUBLE PRECISION NOT NULL DEFAULT 0.2,
        eviction_alert_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        updated_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_explorer_namespaces (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        name TEXT NOT NULL,
        pattern TEXT NOT NULL,
        preset TEXT NOT NULL,
        custom_schema JSONB,
        oversize_threshold_bytes BIGINT NOT NULL DEFAULT 1048576,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_session_explorer_namespaces_conn
        ON session_explorer_namespaces(connection_id);

      CREATE TABLE IF NOT EXISTS webhooks (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name VARCHAR(255) NOT NULL,
        url TEXT NOT NULL,
        secret TEXT,
        enabled BOOLEAN DEFAULT true,
        events TEXT[] NOT NULL,
        headers JSONB DEFAULT '{}',
        retry_policy JSONB NOT NULL,
        delivery_config JSONB,
        alert_config JSONB,
        thresholds JSONB,
        payload_format VARCHAR(20) DEFAULT 'generic',
        routing_key TEXT,
        connection_id TEXT NOT NULL DEFAULT 'env-default',
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      -- Add columns if they don't exist (for existing databases)
      ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS delivery_config JSONB;
      ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS alert_config JSONB;
      ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS thresholds JSONB;
      ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS payload_format VARCHAR(20) DEFAULT 'generic';
      ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS routing_key TEXT;

      CREATE INDEX IF NOT EXISTS idx_webhooks_connection_id ON webhooks(connection_id);

      CREATE TABLE IF NOT EXISTS webhook_deliveries (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        webhook_id UUID NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
        event_type VARCHAR(50) NOT NULL,
        payload JSONB NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'pending',
        status_code INT,
        response_body TEXT,
        attempts INT DEFAULT 0,
        next_retry_at TIMESTAMPTZ,
        connection_id TEXT NOT NULL DEFAULT 'env-default',
        created_at TIMESTAMPTZ DEFAULT NOW(),
        completed_at TIMESTAMPTZ,
        duration_ms INT
      );

      CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_webhook_id ON webhook_deliveries(webhook_id);
      CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_retry ON webhook_deliveries(status, next_retry_at) WHERE status = 'retrying';
      CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_connection_id ON webhook_deliveries(connection_id);
      CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_created_at ON webhook_deliveries(created_at);

      -- Slow Log Entries Table
      CREATE TABLE IF NOT EXISTS slow_log_entries (
        pk SERIAL PRIMARY KEY,
        slowlog_id BIGINT NOT NULL,
        timestamp BIGINT NOT NULL,
        duration BIGINT NOT NULL,
        command TEXT[] NOT NULL DEFAULT '{}',
        client_address TEXT,
        client_name TEXT,
        captured_at BIGINT NOT NULL,
        source_host TEXT NOT NULL,
        source_port INTEGER NOT NULL,
        source_run_id TEXT NOT NULL DEFAULT '',
        connection_id TEXT NOT NULL DEFAULT 'env-default',
        UNIQUE(slowlog_id, source_host, source_port, source_run_id, connection_id)
      );

      CREATE INDEX IF NOT EXISTS idx_slowlog_timestamp ON slow_log_entries(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_slowlog_command ON slow_log_entries(command);
      CREATE INDEX IF NOT EXISTS idx_slowlog_duration ON slow_log_entries(duration DESC);
      CREATE INDEX IF NOT EXISTS idx_slowlog_client_name ON slow_log_entries(client_name);
      CREATE INDEX IF NOT EXISTS idx_slowlog_captured_at ON slow_log_entries(captured_at DESC);
      CREATE INDEX IF NOT EXISTS idx_slowlog_connection_id ON slow_log_entries(connection_id);

      -- Log IDs are per server process: source_run_id (INFO server run_id) joins
      -- the unique key, so the same id from two processes behind one address
      -- (a restart, a reused pod IP) is kept. Legacy rows keep source_run_id = ''.
      -- The widened key and the lookup indexes are built CONCURRENTLY after this
      -- batch, and the narrower legacy keys dropped, see migrateLogSourceKeys()
      -- and ensureAnalyticsIndexes().
      ALTER TABLE slow_log_entries ADD COLUMN IF NOT EXISTS source_run_id TEXT NOT NULL DEFAULT '';

      -- Command Log Entries Table (Valkey-specific)
      CREATE TABLE IF NOT EXISTS command_log_entries (
        pk SERIAL PRIMARY KEY,
        commandlog_id BIGINT NOT NULL,
        timestamp BIGINT NOT NULL,
        duration BIGINT NOT NULL,
        command TEXT[] NOT NULL DEFAULT '{}',
        client_address TEXT,
        client_name TEXT,
        log_type TEXT NOT NULL,
        captured_at BIGINT NOT NULL,
        source_host TEXT NOT NULL,
        source_port INTEGER NOT NULL,
        source_run_id TEXT NOT NULL DEFAULT '',
        connection_id TEXT NOT NULL DEFAULT 'env-default',
        UNIQUE(commandlog_id, log_type, source_host, source_port, source_run_id, connection_id)
      );

      CREATE INDEX IF NOT EXISTS idx_commandlog_timestamp ON command_log_entries(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_commandlog_type ON command_log_entries(log_type);
      CREATE INDEX IF NOT EXISTS idx_commandlog_duration ON command_log_entries(duration DESC);
      CREATE INDEX IF NOT EXISTS idx_commandlog_client_name ON command_log_entries(client_name);
      CREATE INDEX IF NOT EXISTS idx_commandlog_captured_at ON command_log_entries(captured_at DESC);
      CREATE INDEX IF NOT EXISTS idx_commandlog_connection_id ON command_log_entries(connection_id);

      -- See slow_log_entries: the widened key is built by migrateLogSourceKeys().
      ALTER TABLE command_log_entries ADD COLUMN IF NOT EXISTS source_run_id TEXT NOT NULL DEFAULT '';

      -- Latency Snapshots Table
      CREATE TABLE IF NOT EXISTS latency_snapshots (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        timestamp BIGINT NOT NULL,
        event_name VARCHAR NOT NULL,
        latest_event_timestamp BIGINT NOT NULL,
        max_latency INTEGER NOT NULL,
        connection_id TEXT NOT NULL DEFAULT 'env-default'
      );

      CREATE INDEX IF NOT EXISTS idx_latency_snap_timestamp ON latency_snapshots(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_latency_snap_event_name ON latency_snapshots(event_name);
      CREATE INDEX IF NOT EXISTS idx_latency_snap_connection_id ON latency_snapshots(connection_id);

      -- Latency Histograms Table
      CREATE TABLE IF NOT EXISTS latency_histograms (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        timestamp BIGINT NOT NULL,
        histogram_data JSONB NOT NULL,
        connection_id TEXT NOT NULL DEFAULT 'env-default'
      );

      CREATE INDEX IF NOT EXISTS idx_latency_hist_timestamp ON latency_histograms(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_latency_hist_connection_id ON latency_histograms(connection_id);

      -- Memory Snapshots Table
      CREATE TABLE IF NOT EXISTS memory_snapshots (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        timestamp BIGINT NOT NULL,
        used_memory BIGINT NOT NULL,
        used_memory_rss BIGINT,
        used_memory_peak BIGINT,
        mem_fragmentation_ratio DOUBLE PRECISION,
        maxmemory BIGINT NOT NULL DEFAULT 0,
        allocator_frag_ratio DOUBLE PRECISION DEFAULT 0,
        ops_per_sec BIGINT NOT NULL DEFAULT 0,
        cpu_sys DOUBLE PRECISION NOT NULL DEFAULT 0,
        cpu_user DOUBLE PRECISION NOT NULL DEFAULT 0,
        io_threaded_reads BIGINT DEFAULT 0,
        io_threaded_writes BIGINT DEFAULT 0,
        connection_id TEXT NOT NULL DEFAULT 'env-default'
      );

      CREATE INDEX IF NOT EXISTS idx_memory_snap_timestamp ON memory_snapshots(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_memory_snap_connection_id ON memory_snapshots(connection_id);

      CREATE TABLE IF NOT EXISTS command_stats_samples (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        command TEXT NOT NULL,
        calls_total BIGINT NOT NULL DEFAULT 0,
        usec_total BIGINT DEFAULT 0,
        usec_per_call DOUBLE PRECISION DEFAULT 0,
        rejected_calls BIGINT DEFAULT 0,
        failed_calls BIGINT DEFAULT 0,
        calls_delta BIGINT NOT NULL,
        usec_delta BIGINT,
        interval_ms INTEGER NOT NULL,
        captured_at BIGINT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_cmdstat_captured_at
        ON command_stats_samples(connection_id, command, captured_at);
      CREATE INDEX IF NOT EXISTS idx_cmdstat_captured_at_global
        ON command_stats_samples(captured_at);

      CREATE TABLE IF NOT EXISTS latency_stats_samples (
        id UUID PRIMARY KEY,
        connection_id TEXT NOT NULL,
        command TEXT NOT NULL,
        p50_us DOUBLE PRECISION NOT NULL DEFAULT 0,
        p99_us DOUBLE PRECISION NOT NULL DEFAULT 0,
        p999_us DOUBLE PRECISION NOT NULL DEFAULT 0,
        server_version TEXT NOT NULL DEFAULT '',
        captured_at BIGINT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_latstat_cmd_captured_at
        ON latency_stats_samples(connection_id, command, captured_at);
      CREATE INDEX IF NOT EXISTS idx_latstat_captured_at
        ON latency_stats_samples(connection_id, captured_at);
      CREATE INDEX IF NOT EXISTS idx_latstat_captured_at_global
        ON latency_stats_samples(captured_at);

      CREATE TABLE IF NOT EXISTS replication_divergence_windows (
        id UUID PRIMARY KEY,
        connection_id TEXT NOT NULL,
        replica_addr TEXT NOT NULL,
        window_start BIGINT NOT NULL,
        window_end BIGINT NOT NULL,
        gap_bytes DOUBLE PRECISION NOT NULL,
        bytes_per_sec DOUBLE PRECISION,
        seconds_behind DOUBLE PRECISION
      );
      ALTER TABLE replication_divergence_windows ADD COLUMN IF NOT EXISTS replica_gap_bytes DOUBLE PRECISION;
      ALTER TABLE replication_divergence_windows ADD COLUMN IF NOT EXISTS replica_view TEXT;

      CREATE INDEX IF NOT EXISTS idx_repl_div_replica_end
        ON replication_divergence_windows(connection_id, replica_addr, window_end);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_repl_div_window
        ON replication_divergence_windows(connection_id, replica_addr, window_start, window_end);
      CREATE INDEX IF NOT EXISTS idx_repl_div_end
        ON replication_divergence_windows(window_end);

      CREATE TABLE IF NOT EXISTS ai_cache_samples (
        id UUID PRIMARY KEY,
        connection_id TEXT NOT NULL,
        instance_field TEXT NOT NULL,
        instance_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        timestamp BIGINT NOT NULL,
        hits BIGINT NOT NULL DEFAULT 0,
        misses BIGINT NOT NULL DEFAULT 0,
        hit_rate DOUBLE PRECISION,
        cost_saved_micros BIGINT NOT NULL DEFAULT 0,
        evictions BIGINT NOT NULL DEFAULT 0,
        items BIGINT,
        index_bytes BIGINT,
        threshold DOUBLE PRECISION,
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
        start_time_ms BIGINT NOT NULL,
        duration_ns BIGINT NOT NULL DEFAULT 0,
        status_code INTEGER NOT NULL DEFAULT 0,
        status_message TEXT,
        attributes TEXT NOT NULL DEFAULT '{}',
        ingested_at BIGINT NOT NULL,
        PRIMARY KEY (trace_id, span_id)
      );

      CREATE INDEX IF NOT EXISTS idx_otel_trace ON otel_spans(trace_id);
      CREATE INDEX IF NOT EXISTS idx_otel_start ON otel_spans(start_time_ms);
      -- idx_otel_ingested is built separately, CONCURRENTLY, after this
      -- transactional batch — see ensureOtelIngestedIndex(). A plain CREATE
      -- INDEX here would hold a write lock while it builds, and on a database
      -- already flooded via the public ingest route that is a startup stall.

      CREATE TABLE IF NOT EXISTS vector_index_snapshots (
        id TEXT PRIMARY KEY,
        timestamp BIGINT NOT NULL,
        connection_id TEXT NOT NULL,
        index_name TEXT NOT NULL,
        num_docs INTEGER NOT NULL,
        num_records INTEGER NOT NULL DEFAULT 0,
        num_deleted_docs INTEGER NOT NULL DEFAULT 0,
        indexing_failures INTEGER NOT NULL DEFAULT 0,
        indexing_failures_delta INTEGER NOT NULL DEFAULT 0,
        percent_indexed DOUBLE PRECISION NOT NULL DEFAULT 0,
        indexing_state TEXT NOT NULL DEFAULT 'indexed',
        total_indexing_time BIGINT NOT NULL DEFAULT 0,
        memory_size_mb DOUBLE PRECISION NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_vis_timestamp ON vector_index_snapshots(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_vis_connection_index ON vector_index_snapshots(connection_id, index_name);

      -- Migrate a pre-singleton cve_advisories table (dataset_version as primary
      -- key) to the new shape. Detection and the DROP are both driven off
      -- current_schema() so they always resolve to the same table, and a guard
      -- failure here must never abort the rest of schema creation.
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = current_schema()
            AND table_name = 'cve_advisories'
            AND column_name = 'dataset_version'
        ) AND NOT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = current_schema()
            AND table_name = 'cve_advisories'
            AND column_name = 'id'
        ) THEN
          EXECUTE format('DROP TABLE %I.%I', current_schema(), 'cve_advisories');
        END IF;
      EXCEPTION WHEN OTHERS THEN
        -- Never let a migration-guard failure take down the rest of createSchema(),
        -- but never let it pass unnoticed either
        RAISE WARNING 'cve_advisories migration guard failed: % (%)', SQLERRM, SQLSTATE;
      END $$;

      CREATE TABLE IF NOT EXISTS cve_advisories (
        id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        dataset_version TEXT NOT NULL,
        refreshed_at BIGINT NOT NULL,
        advisories JSONB NOT NULL,
        snapshots JSONB NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cve_scan_results (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        dataset_version TEXT NOT NULL,
        scanned_at BIGINT NOT NULL,
        last_checked_at BIGINT NOT NULL,
        result JSONB NOT NULL,
        seq BIGSERIAL NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_cve_scan_connection
        ON cve_scan_results(connection_id, scanned_at DESC);

      ALTER TABLE vector_index_snapshots ADD COLUMN IF NOT EXISTS num_records INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE vector_index_snapshots ADD COLUMN IF NOT EXISTS num_deleted_docs INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE vector_index_snapshots ADD COLUMN IF NOT EXISTS indexing_failures INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE vector_index_snapshots ADD COLUMN IF NOT EXISTS indexing_failures_delta INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE vector_index_snapshots ADD COLUMN IF NOT EXISTS percent_indexed DOUBLE PRECISION NOT NULL DEFAULT 0;
      ALTER TABLE vector_index_snapshots ADD COLUMN IF NOT EXISTS indexing_state TEXT NOT NULL DEFAULT 'indexed';
      ALTER TABLE vector_index_snapshots ADD COLUMN IF NOT EXISTS total_indexing_time BIGINT NOT NULL DEFAULT 0;

      ALTER TABLE command_stats_samples ADD COLUMN IF NOT EXISTS calls_total BIGINT NOT NULL DEFAULT 0;
      ALTER TABLE command_stats_samples ADD COLUMN IF NOT EXISTS usec_total BIGINT NOT NULL DEFAULT 0;
      ALTER TABLE command_stats_samples ADD COLUMN IF NOT EXISTS usec_per_call DOUBLE PRECISION NOT NULL DEFAULT 0;
      ALTER TABLE command_stats_samples ADD COLUMN IF NOT EXISTS rejected_calls BIGINT NOT NULL DEFAULT 0;
      ALTER TABLE command_stats_samples ADD COLUMN IF NOT EXISTS failed_calls BIGINT NOT NULL DEFAULT 0;

      -- Idempotent migration for existing deployments without ops/CPU/IO columns
      ALTER TABLE memory_snapshots ADD COLUMN IF NOT EXISTS ops_per_sec BIGINT NOT NULL DEFAULT 0;
      ALTER TABLE memory_snapshots ADD COLUMN IF NOT EXISTS cpu_sys DOUBLE PRECISION NOT NULL DEFAULT 0;
      ALTER TABLE memory_snapshots ADD COLUMN IF NOT EXISTS cpu_user DOUBLE PRECISION NOT NULL DEFAULT 0;
      ALTER TABLE memory_snapshots ADD COLUMN IF NOT EXISTS io_threaded_reads BIGINT NOT NULL DEFAULT 0;
      ALTER TABLE memory_snapshots ADD COLUMN IF NOT EXISTS io_threaded_writes BIGINT NOT NULL DEFAULT 0;
      ALTER TABLE memory_snapshots ADD COLUMN IF NOT EXISTS connected_clients BIGINT;
      ALTER TABLE memory_snapshots ADD COLUMN IF NOT EXISTS maxclients BIGINT;
      ALTER TABLE memory_snapshots ADD COLUMN IF NOT EXISTS total_keys BIGINT;

      ALTER TABLE memory_snapshots ALTER COLUMN used_memory_rss DROP NOT NULL;
      ALTER TABLE memory_snapshots ALTER COLUMN used_memory_peak DROP NOT NULL;
      ALTER TABLE memory_snapshots ALTER COLUMN mem_fragmentation_ratio DROP NOT NULL;
      ALTER TABLE memory_snapshots ALTER COLUMN allocator_frag_ratio DROP NOT NULL;
      ALTER TABLE memory_snapshots ALTER COLUMN io_threaded_reads DROP NOT NULL;
      ALTER TABLE memory_snapshots ALTER COLUMN io_threaded_writes DROP NOT NULL;

      ALTER TABLE command_stats_samples ALTER COLUMN usec_total DROP NOT NULL;
      ALTER TABLE command_stats_samples ALTER COLUMN usec_per_call DROP NOT NULL;
      ALTER TABLE command_stats_samples ALTER COLUMN rejected_calls DROP NOT NULL;
      ALTER TABLE command_stats_samples ALTER COLUMN failed_calls DROP NOT NULL;
      ALTER TABLE command_stats_samples ALTER COLUMN usec_delta DROP NOT NULL;

      -- Database Connections Table (stores multi-database connection configs)
      CREATE TABLE IF NOT EXISTS connections (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        host TEXT NOT NULL,
        port INTEGER NOT NULL,
        username TEXT,
        password TEXT,
        password_encrypted BOOLEAN NOT NULL DEFAULT false,
        db_index INTEGER NOT NULL DEFAULT 0,
        tls BOOLEAN NOT NULL DEFAULT false,
        ssh_tunnel TEXT,
        is_default BOOLEAN NOT NULL DEFAULT false,
        created_at BIGINT NOT NULL,
        updated_at BIGINT
      );

      -- Migration: add password_encrypted column if it doesn't exist
      ALTER TABLE connections ADD COLUMN IF NOT EXISTS password_encrypted BOOLEAN NOT NULL DEFAULT false;

      -- Migration: add ssh_tunnel column if it doesn't exist
      ALTER TABLE connections ADD COLUMN IF NOT EXISTS ssh_tunnel TEXT;

      ALTER TABLE connections ADD COLUMN IF NOT EXISTS connection_type TEXT;

      ALTER TABLE connections ADD COLUMN IF NOT EXISTS auto_register_nodes BOOLEAN;
      ALTER TABLE connections ADD COLUMN IF NOT EXISTS membership TEXT;
      ALTER TABLE connections ADD COLUMN IF NOT EXISTS node_availability_zones TEXT;
      ALTER TABLE connections ADD COLUMN IF NOT EXISTS managed_by TEXT;
      ALTER TABLE connections ADD COLUMN IF NOT EXISTS memory_limit_bytes BIGINT;
      ALTER TABLE connections ADD COLUMN IF NOT EXISTS node_username TEXT;
      ALTER TABLE connections ADD COLUMN IF NOT EXISTS node_password TEXT;
      ALTER TABLE connections ADD COLUMN IF NOT EXISTS node_password_encrypted BOOLEAN;
      -- Migration: custom CA / client certificate material and auth mode (mTLS).
      ALTER TABLE connections ADD COLUMN IF NOT EXISTS tls_config TEXT;
      ALTER TABLE connections ADD COLUMN IF NOT EXISTS auth_mode TEXT;

      CREATE INDEX IF NOT EXISTS idx_connections_is_default ON connections(is_default);

      -- Agent Tokens Table (cloud-only)
      CREATE TABLE IF NOT EXISTS agent_tokens (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'agent',
        token_hash TEXT NOT NULL UNIQUE,
        created_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL,
        revoked_at BIGINT,
        last_used_at BIGINT,
        user_id TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_agent_tokens_hash ON agent_tokens(token_hash);

      ALTER TABLE agent_tokens ADD COLUMN IF NOT EXISTS type TEXT NOT NULL DEFAULT 'agent';
      ALTER TABLE agent_tokens ADD COLUMN IF NOT EXISTS user_id TEXT;

      CREATE TABLE IF NOT EXISTS cache_proposals (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        cache_name TEXT NOT NULL,
        cache_type TEXT NOT NULL,
        proposal_type TEXT NOT NULL,
        proposal_payload JSONB NOT NULL,
        reasoning TEXT,
        status TEXT NOT NULL,
        proposed_by TEXT,
        proposed_at BIGINT NOT NULL,
        reviewed_by TEXT,
        reviewed_at BIGINT,
        applied_at BIGINT,
        applied_result JSONB,
        expires_at BIGINT NOT NULL,
        CHECK (cache_type IN ('agent_cache', 'semantic_cache')),
        CHECK (status IN ('pending','approved','rejected','applied','failed','expired')),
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
      -- These were never released; the DROP fires once on dev DBs created
      -- before the rename and is a no-op afterwards.
      DROP INDEX IF EXISTS uniq_cache_proposals_pending_threshold;
      DROP INDEX IF EXISTS uniq_cache_proposals_pending_tool_ttl;
      CREATE UNIQUE INDEX IF NOT EXISTS uniq_cache_proposals_pending_threshold_v2
        ON cache_proposals(
          connection_id,
          cache_name,
          COALESCE(proposal_payload->>'category', '__betterdb_null__')
        )
        WHERE status = 'pending' AND proposal_type = 'threshold_adjust';
      CREATE UNIQUE INDEX IF NOT EXISTS uniq_cache_proposals_pending_tool_ttl_v2
        ON cache_proposals(
          connection_id,
          cache_name,
          COALESCE(proposal_payload->>'tool_name', '__betterdb_null__')
        )
        WHERE status = 'pending' AND proposal_type = 'tool_ttl_adjust';

      CREATE TABLE IF NOT EXISTS cache_proposal_audit (
        id TEXT PRIMARY KEY,
        proposal_id TEXT NOT NULL REFERENCES cache_proposals(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL,
        event_payload JSONB,
        event_at BIGINT NOT NULL,
        actor TEXT,
        actor_source TEXT NOT NULL,
        CHECK (event_type IN ('proposed','approved','rejected','edited_and_approved','applied','failed','expired','outcome_evaluated')),
        CHECK (actor_source IN ('ui','mcp','system'))
      );

      CREATE INDEX IF NOT EXISTS idx_cache_proposal_audit_proposal
        ON cache_proposal_audit(proposal_id, event_at DESC);

      CREATE TABLE IF NOT EXISTS memory_proposals (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        store_name TEXT NOT NULL,
        proposal_type TEXT NOT NULL,
        proposal_payload JSONB NOT NULL,
        reasoning TEXT,
        status TEXT NOT NULL,
        proposed_by TEXT,
        proposed_at BIGINT NOT NULL,
        reviewed_by TEXT,
        reviewed_at BIGINT,
        applying_at BIGINT,
        applied_at BIGINT,
        applied_result JSONB,
        expires_at BIGINT NOT NULL,
        target_discriminator TEXT,
        CHECK (proposal_type = 'forget'),
        CHECK (status IN ('pending','approved','applying','applied','failed','rejected','expired'))
      );

      ALTER TABLE memory_proposals ADD COLUMN IF NOT EXISTS applying_at BIGINT;
      ALTER TABLE memory_proposals ADD COLUMN IF NOT EXISTS target_discriminator TEXT;
      -- Rows already sitting in applying were claimed by a process that no
      -- longer exists (an upgrade restarts it), so they are stuck by
      -- definition. Without a claim time the sweep would skip them forever,
      -- which is precisely the state #277 exists to clear.
      UPDATE memory_proposals
        SET applying_at = COALESCE(reviewed_at, proposed_at)
        WHERE status = 'applying' AND applying_at IS NULL;

      CREATE INDEX IF NOT EXISTS idx_memory_proposals_conn_status_proposed
        ON memory_proposals(connection_id, status, proposed_at DESC);
      CREATE INDEX IF NOT EXISTS idx_memory_proposals_pending_lookup
        ON memory_proposals(connection_id, store_name)
        WHERE status = 'pending';
      CREATE INDEX IF NOT EXISTS idx_memory_proposals_applying
        ON memory_proposals(applying_at)
        WHERE status = 'applying';
      -- Closes the duplicate-pending race: the guard was list -> compare in JS
      -- -> insert, so two concurrent proposeForget calls for one target both
      -- passed the pre-check. Partial so a target can be proposed again once
      -- the previous one is approved, rejected or expired.
      CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_proposals_pending_target
        ON memory_proposals(connection_id, store_name, target_discriminator)
        WHERE status = 'pending' AND target_discriminator IS NOT NULL;

      CREATE TABLE IF NOT EXISTS memory_proposal_audit (
        id TEXT PRIMARY KEY,
        proposal_id TEXT NOT NULL REFERENCES memory_proposals(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL,
        event_payload JSONB,
        event_at BIGINT NOT NULL,
        actor TEXT,
        actor_source TEXT NOT NULL,
        CHECK (event_type IN ('proposed','approved','rejected','edited_and_approved','applied','failed','expired','outcome_evaluated')),
        CHECK (actor_source IN ('ui','mcp','system'))
      );

      CREATE INDEX IF NOT EXISTS idx_memory_proposal_audit_proposal
        ON memory_proposal_audit(proposal_id, event_at DESC);

      -- Monitor Capture Sessions Table
      CREATE TABLE IF NOT EXISTS capture_sessions (
        id UUID PRIMARY KEY,
        connection_id TEXT NOT NULL,
        status VARCHAR(20) NOT NULL,
        source VARCHAR(20) NOT NULL,
        trigger_id UUID,
        schedule_id UUID,
        requested_by TEXT,
        started_at BIGINT NOT NULL,
        ended_at BIGINT,
        duration_ms BIGINT,
        byte_count BIGINT NOT NULL DEFAULT 0,
        line_count BIGINT NOT NULL DEFAULT 0,
        byte_cap BIGINT NOT NULL,
        line_cap BIGINT NOT NULL,
        termination_reason TEXT,
        target_node TEXT,
        node_segments JSONB,
        counter_snapshots JSONB,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        CHECK (status IN ('running','completed','truncated','failed','skipped')),
        CHECK (source IN ('manual','trigger','schedule'))
      );

      ALTER TABLE capture_sessions ADD COLUMN IF NOT EXISTS target_node TEXT;
      ALTER TABLE capture_sessions ADD COLUMN IF NOT EXISTS node_segments JSONB;
      ALTER TABLE capture_sessions ADD COLUMN IF NOT EXISTS counter_snapshots JSONB;

      CREATE INDEX IF NOT EXISTS idx_capture_sessions_connection_id ON capture_sessions(connection_id);
      CREATE INDEX IF NOT EXISTS idx_capture_sessions_started_at ON capture_sessions(started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_capture_sessions_status ON capture_sessions(status, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_capture_sessions_source ON capture_sessions(source, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_capture_sessions_ended_at ON capture_sessions(ended_at);

      -- Monitor Capture Chunks Table (one row per batched MONITOR-line chunk; populated by CaptureWriter in a later PR)
      CREATE TABLE IF NOT EXISTS capture_chunks (
        session_id UUID NOT NULL REFERENCES capture_sessions(id) ON DELETE CASCADE,
        chunk_index INTEGER NOT NULL,
        bytes BYTEA NOT NULL,
        line_count INTEGER NOT NULL,
        first_ts BIGINT NOT NULL,
        last_ts BIGINT NOT NULL,
        node_id TEXT,
        PRIMARY KEY(session_id, chunk_index)
      );

      ALTER TABLE capture_chunks ADD COLUMN IF NOT EXISTS node_id TEXT;

      CREATE INDEX IF NOT EXISTS idx_capture_chunks_session ON capture_chunks(session_id, chunk_index);
      CREATE INDEX IF NOT EXISTS idx_capture_chunks_last_ts ON capture_chunks(last_ts);

      -- Pro+ Capture Triggers Table (PR 15)
      CREATE TABLE IF NOT EXISTS capture_triggers (
        id UUID PRIMARY KEY,
        connection_id TEXT NOT NULL,
        metric_type TEXT NOT NULL,
        anomaly_type TEXT NOT NULL,
        expires_at BIGINT NOT NULL,
        created_at BIGINT NOT NULL,
        created_by TEXT,
        status VARCHAR(20) NOT NULL,
        fired_at BIGINT,
        fired_session_id UUID,
        skip_reason TEXT,
        CHECK (status IN ('configured','queued','fired','skipped','expired','cancelled'))
      );

      CREATE INDEX IF NOT EXISTS idx_capture_triggers_conn_status
        ON capture_triggers(connection_id, status, expires_at);
      CREATE INDEX IF NOT EXISTS idx_capture_triggers_dedup
        ON capture_triggers(connection_id, metric_type, anomaly_type, status);

      -- Pro+ Scheduled Captures Table (PR 19, cron column added in PR 20)
      CREATE TABLE IF NOT EXISTS scheduled_captures (
        id UUID PRIMARY KEY,
        connection_id TEXT NOT NULL,
        interval_seconds INTEGER,
        cron_expression TEXT,
        duration_ms INTEGER NOT NULL CHECK (duration_ms > 0),
        status VARCHAR(20) NOT NULL,
        created_at BIGINT NOT NULL,
        created_by TEXT,
        last_fired_at BIGINT,
        last_fired_session_id UUID,
        last_skip_reason TEXT,
        CHECK (status IN ('enabled','disabled')),
        CHECK (
          (interval_seconds IS NOT NULL AND cron_expression IS NULL)
          OR (interval_seconds IS NULL AND cron_expression IS NOT NULL)
        ),
        CHECK (interval_seconds IS NULL OR interval_seconds >= 10)
      );

      CREATE INDEX IF NOT EXISTS idx_scheduled_captures_conn_status
        ON scheduled_captures(connection_id, status);

      -- Idempotent migration for deployments that ran the PR 19 schema
      ALTER TABLE scheduled_captures
        ADD COLUMN IF NOT EXISTS cron_expression TEXT;

      CREATE TABLE IF NOT EXISTS invitations (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        role VARCHAR(20) NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        invited_by TEXT NOT NULL,
        status VARCHAR(20) NOT NULL CHECK (status IN ('pending', 'accepted', 'revoked')),
        created_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS activity_events (
        id TEXT PRIMARY KEY,
        occurred_at BIGINT NOT NULL,
        actor_user_id TEXT NOT NULL,
        actor_email TEXT NOT NULL,
        actor_via VARCHAR(20) NOT NULL CHECK (actor_via IN ('session', 'token', 'cli', 'system', 'anonymous')),
        token_id TEXT,
        action TEXT NOT NULL,
        target_type TEXT,
        target_id TEXT,
        connection_id TEXT,
        status_code INTEGER NOT NULL,
        ip TEXT NOT NULL,
        details TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_activity_events_occurred
        ON activity_events(occurred_at);
      CREATE INDEX IF NOT EXISTS idx_activity_events_actor
        ON activity_events(actor_user_id, occurred_at);
      CREATE INDEX IF NOT EXISTS idx_activity_events_connection
        ON activity_events(connection_id, occurred_at);

      CREATE TABLE IF NOT EXISTS log_capture_gaps (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        log_type VARCHAR(32) NOT NULL CHECK (log_type IN ('slowlog', 'commandlog-slow', 'commandlog-large-request', 'commandlog-large-reply')),
        first_missing_id BIGINT NOT NULL,
        last_missing_id BIGINT NOT NULL,
        missing_count BIGINT NOT NULL,
        cause VARCHAR(20) NOT NULL CHECK (cause IN ('server_evicted', 'fetch_limit', 'monitor_offline')),
        captured_count INTEGER NOT NULL,
        previous_poll_at BIGINT,
        detected_at BIGINT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_log_capture_gaps_conn_detected
        ON log_capture_gaps(connection_id, detected_at);
      CREATE INDEX IF NOT EXISTS idx_log_capture_gaps_detected
        ON log_capture_gaps(detected_at);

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
        created_at BIGINT NOT NULL,
        approved_at BIGINT,
        started_at BIGINT,
        ended_at BIGINT,
        verified_at BIGINT,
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
        cancel_requested_at BIGINT,
        cancel_accepted_at BIGINT,
        cancel_maybe_sent_at BIGINT,
        failed_before_cancel TEXT,
        bytes_estimated DOUBLE PRECISION NOT NULL,
        keys_moved BIGINT NOT NULL,
        slots_moved INTEGER NOT NULL,
        slot_cpu_before DOUBLE PRECISION NOT NULL,
        sending_at BIGINT,
        claim_order BIGINT,
        started_at BIGINT,
        ended_at BIGINT,
        PRIMARY KEY (action_id, step_index)
      );

      ALTER TABLE placement_steps ADD COLUMN IF NOT EXISTS claim_order BIGINT;
      ALTER TABLE placement_actions ADD COLUMN IF NOT EXISTS proposed_by TEXT;
      ALTER TABLE placement_steps ADD COLUMN IF NOT EXISTS cancel_maybe_sent_at BIGINT;

      CREATE TABLE IF NOT EXISTS placement_locks (
        node_id TEXT PRIMARY KEY,
        action_id TEXT NOT NULL,
        acquired_at BIGINT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_placement_locks_action
        ON placement_locks(action_id);

      ${ACTIONS_DDL}
      ${ACTION_MODES_ADDED_COLUMNS.map(
        ([column, type]) => `ALTER TABLE action_modes ADD COLUMN IF NOT EXISTS ${column} ${type};`,
      ).join('\n      ')}
      ${ACTIONS_ADDED_COLUMNS.map(
        ([column, type]) => `ALTER TABLE actions ADD COLUMN IF NOT EXISTS ${column} ${type};`,
      ).join('\n      ')}

      ${SCALE_RECOMMENDATION_DDL}
      ${SCALE_RECOMMENDATION_ADDED_COLUMNS.map(
        ([column, type]) =>
          `ALTER TABLE scale_recommendations ADD COLUMN IF NOT EXISTS ${column} ${type};`,
      ).join('\n      ')}
      ${SCALE_RECOMMENDATION_INDEX_DDL}
      ${LOAD_SAMPLE_ADDED_COLUMNS.map(
        ([column, type]) =>
          `ALTER TABLE cluster_node_load_samples ADD COLUMN IF NOT EXISTS ${column} ${type};`,
      ).join('\n      ')}
      CREATE INDEX IF NOT EXISTS idx_cluster_node_load_samples_unstamped
        ON cluster_node_load_samples(cluster_id, timestamp)
        WHERE commit_xid IS NULL;
    `);
  }

  async saveBulkDeleteAudit(record: StoredBulkDeleteAudit): Promise<string> {
    if (!this.pool) throw new Error('Database not initialized');

    await this.pool.query(
      `INSERT INTO bulk_delete_audits (
        id, connection_id, timestamp, completed_at, status,
        match_pattern, type_filter, scope,
        matched, deleted, batches, nodes, truncated, skipped_nodes,
        error, source_host, source_port
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
      ON CONFLICT (id) DO UPDATE SET
        completed_at = EXCLUDED.completed_at,
        status = EXCLUDED.status,
        matched = EXCLUDED.matched,
        deleted = EXCLUDED.deleted,
        batches = EXCLUDED.batches,
        nodes = EXCLUDED.nodes,
        truncated = EXCLUDED.truncated,
        skipped_nodes = EXCLUDED.skipped_nodes,
        error = EXCLUDED.error`,
      [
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
        record.truncated,
        record.skippedNodes ?? [],
        record.error ?? null,
        record.sourceHost ?? null,
        record.sourcePort ?? null,
      ],
    );

    return record.id;
  }

  async markInterruptedBulkDeleteRuns(error: string, completedAt: number): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      `UPDATE bulk_delete_audits
       SET status = 'failed', error = $1, completed_at = $2
       WHERE status = 'running'`,
      [error, completedAt],
    );
    return result.rowCount ?? 0;
  }

  async getBulkDeleteAudits(
    options: BulkDeleteAuditQueryOptions = {},
  ): Promise<StoredBulkDeleteAudit[]> {
    if (!this.pool) throw new Error('Database not initialized');

    const conditions: string[] = [];
    const params: Array<string | number> = [];
    let idx = 1;
    if (options.connectionId) {
      conditions.push(`connection_id = $${idx++}`);
      params.push(options.connectionId);
    }
    if (options.startTime) {
      conditions.push(`timestamp >= $${idx++}`);
      params.push(options.startTime);
    }
    if (options.endTime) {
      conditions.push(`timestamp <= $${idx++}`);
      params.push(options.endTime);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(options.limit ?? 100);

    const result = await this.pool.query(
      `SELECT * FROM bulk_delete_audits ${where} ORDER BY timestamp DESC LIMIT $${idx}`,
      params,
    );

    return result.rows.map((row: Record<string, unknown>) => ({
      id: row.id as string,
      connectionId: row.connection_id as string,
      timestamp: Number(row.timestamp),
      completedAt: row.completed_at === null ? null : Number(row.completed_at),
      status: row.status as StoredBulkDeleteAudit['status'],
      match: row.match_pattern as string,
      type: (row.type_filter as string | null) ?? null,
      scope: row.scope as StoredBulkDeleteAudit['scope'],
      matched: Number(row.matched),
      deleted: Number(row.deleted),
      batches: Number(row.batches),
      nodes: Number(row.nodes),
      truncated: Boolean(row.truncated),
      skippedNodes: Array.isArray(row.skipped_nodes) ? (row.skipped_nodes as string[]) : [],
      error: (row.error as string | null) ?? null,
      sourceHost: (row.source_host as string | null) ?? null,
      sourcePort: row.source_port === null ? null : Number(row.source_port),
    }));
  }

  async saveAnomalyEvent(event: StoredAnomalyEvent, connectionId: string): Promise<string> {
    if (!this.pool) throw new Error('Database not initialized');
    await this.pool.query(ANOMALY_EVENT_UPSERT, anomalyEventParams(event, connectionId));
    return event.id;
  }

  async saveAnomalyEventIfNoneOpen(
    event: StoredAnomalyEvent,
    connectionId: string,
  ): Promise<boolean> {
    const dedupeKey = event.dedupeKey;
    return this.inTransaction(async (client) => {
      if (dedupeKey !== undefined) {
        await client.query(
          `SELECT pg_advisory_xact_lock(hashtext('betterdb.anomaly-open:' || current_schema() || ':' || $1 || ':' || $2))`,
          [connectionId, dedupeKey],
        );
        const open = await client.query(
          `SELECT 1 FROM anomaly_events
           WHERE connection_id = $1 AND dedupe_key = $2 AND resolved = false
           LIMIT 1`,
          [connectionId, dedupeKey],
        );
        if ((open.rowCount ?? 0) > 0) return false;
      }
      await client.query(ANOMALY_EVENT_UPSERT, anomalyEventParams(event, connectionId));
      return true;
    });
  }

  async saveAnomalyEvents(events: StoredAnomalyEvent[], connectionId: string): Promise<number> {
    if (!this.pool || events.length === 0) return 0;
    const result = await this.pool.query(
      anomalyEventUpsert(events.length),
      events.flatMap((event) => anomalyEventParams(event, connectionId)),
    );

    return result.rowCount ?? 0;
  }

  async getAnomalyEvents(options: AnomalyQueryOptions = {}): Promise<StoredAnomalyEvent[]> {
    if (!this.pool) throw new Error('Database not initialized');

    const conditions: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;

    if (options.connectionId && options.aboutNode?.connectionIds.length) {
      conditions.push(
        `(connection_id = $${paramIndex++} OR (connection_id = ANY($${paramIndex++}) AND anomaly_event_node_id(node) = $${paramIndex++}))`,
      );
      params.push(options.connectionId, options.aboutNode.connectionIds, options.aboutNode.nodeId);
    } else if (options.connectionId) {
      conditions.push(`connection_id = $${paramIndex++}`);
      params.push(options.connectionId);
    }
    if (options.startTime) {
      conditions.push(`timestamp >= $${paramIndex++}`);
      params.push(options.startTime);
    }
    if (options.endTime) {
      conditions.push(`timestamp <= $${paramIndex++}`);
      params.push(options.endTime);
    }
    if (options.savedAfter !== undefined) {
      conditions.push(`created_at >= to_timestamp($${paramIndex++} / 1000.0)`);
      params.push(options.savedAfter);
    }
    if (options.severity) {
      conditions.push(`severity = $${paramIndex++}`);
      params.push(options.severity);
    }
    if (options.metricType) {
      conditions.push(`metric_type = $${paramIndex++}`);
      params.push(options.metricType);
    }
    if (options.resolved !== undefined) {
      conditions.push(`resolved = $${paramIndex++}`);
      params.push(options.resolved);
    }
    if (options.scope) {
      conditions.push(`(scope_id = $${paramIndex++} OR connection_id = ANY($${paramIndex++}))`);
      params.push(options.scope.id, options.scope.connectionIds);
    }
    if (options.nodeAddr) {
      conditions.push(`node_addr = $${paramIndex++}`);
      params.push(options.nodeAddr);
    } else if (options.nodeAddr !== undefined) {
      conditions.push("(node_addr IS NULL OR node_addr = '')");
    }
    if (options.commands?.length) {
      conditions.push(`commands = $${paramIndex++}::text[]`);
      params.push(options.commands);
    } else if (options.commands !== undefined) {
      conditions.push('(commands IS NULL OR cardinality(commands) = 0)');
    }
    if (options.dedupeKeys) {
      conditions.push(`dedupe_key = ANY($${paramIndex++}::text[])`);
      params.push(options.dedupeKeys);
    }
    if (options.excludeFleetMembers) {
      conditions.push('fleet_episode_id IS NULL');
    }
    if (options.fleetEpisodeId) {
      const episode = paramIndex++;
      conditions.push(`(id::text = $${episode} OR fleet_episode_id = $${episode})`);
      params.push(options.fleetEpisodeId);
    }
    const direction = options.order === 'asc' ? 'ASC' : 'DESC';
    if (options.after) {
      const past = direction === 'ASC' ? '>' : '<';
      const time = paramIndex++;
      conditions.push(
        `(timestamp ${past} $${time} OR (timestamp = $${time} AND id ${past} $${paramIndex++}))`,
      );
      params.push(options.after.timestamp, options.after.id);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;

    const result = await this.pool.query(
      `SELECT
        id, timestamp, metric_type, anomaly_type, severity,
        value, baseline, std_dev, z_score, threshold,
        message, correlation_id, related_metrics, replica_addr, node_addr, node, dedupe_key, commands, event_sequence,
        kind, retry_trigger, fleet_episode_id, cluster_wide, affected_connections, scope_connections, fleet_joined_late,
        resolved, resolved_at, duration_ms,
        source_host, source_port, connection_id, scope_id
      FROM anomaly_events
      ${whereClause}
      ORDER BY timestamp ${direction}, id ${direction}
      LIMIT $${paramIndex++} OFFSET $${paramIndex++}`,
      [...params, limit, offset],
    );

    return result.rows.map((row) => this.mappers.mapAnomalyEventRow(row));
  }

  async getAnomalyStats(
    startTime?: number,
    endTime?: number,
    connectionId?: string,
  ): Promise<AnomalyStats> {
    if (!this.pool) throw new Error('Database not initialized');

    const conditions: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;

    if (connectionId) {
      conditions.push(`connection_id = $${paramIndex++}`);
      params.push(connectionId);
    }
    if (startTime) {
      conditions.push(`timestamp >= $${paramIndex++}`);
      params.push(startTime);
    }
    if (endTime) {
      conditions.push(`timestamp <= $${paramIndex++}`);
      params.push(endTime);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const totalResult = await this.pool.query(
      `SELECT COUNT(*) as total FROM anomaly_events ${whereClause}`,
      params,
    );

    const severityResult = await this.pool.query(
      `SELECT severity, COUNT(*) as count FROM anomaly_events ${whereClause} GROUP BY severity`,
      params,
    );

    const metricResult = await this.pool.query(
      `SELECT metric_type, COUNT(*) as count FROM anomaly_events ${whereClause} GROUP BY metric_type`,
      params,
    );

    const unresolvedConditions = [...conditions];
    if (unresolvedConditions.length > 0) {
      unresolvedConditions.push(`resolved = false`);
    }
    const unresolvedWhereClause =
      unresolvedConditions.length > 0
        ? `WHERE ${unresolvedConditions.join(' AND ')}`
        : 'WHERE resolved = false';

    const unresolvedResult = await this.pool.query(
      `SELECT COUNT(*) as count FROM anomaly_events ${unresolvedWhereClause}`,
      params,
    );

    const bySeverity: Record<string, number> = {};
    for (const row of severityResult.rows) {
      bySeverity[row.severity] = parseInt(row.count);
    }

    const byMetric: Record<string, number> = {};
    for (const row of metricResult.rows) {
      byMetric[row.metric_type] = parseInt(row.count);
    }

    return {
      totalEvents: parseInt(totalResult.rows[0].total),
      bySeverity,
      byMetric,
      byPattern: {},
      unresolvedCount: parseInt(unresolvedResult.rows[0].count),
    };
  }

  async resolveAnomaly(id: string, resolvedAt: number): Promise<boolean> {
    if (!this.pool) throw new Error('Database not initialized');

    const result = await this.pool.query(
      `UPDATE anomaly_events
       SET resolved = true, resolved_at = $2, duration_ms = $2 - timestamp
       WHERE id = $1 AND resolved = false`,
      [id, resolvedAt],
    );

    if ((result.rowCount ?? 0) > 0) return true;
    // No row updated — distinguish an already-resolved anomaly (idempotent success)
    // from a non-existent one, so group resolution isn't failed by an already-closed member.
    const existing = await this.pool.query('SELECT 1 FROM anomaly_events WHERE id = $1', [id]);
    return (existing.rowCount ?? 0) > 0;
  }
  async resolveOpenAnomaly(id: string, resolvedAt: number): Promise<boolean> {
    if (!this.pool) throw new Error('Database not initialized');

    const result = await this.pool.query(
      `UPDATE anomaly_events
       SET resolved = true, resolved_at = $2, duration_ms = $2 - timestamp
       WHERE id = $1 AND resolved = false`,
      [id, resolvedAt],
    );
    return (result.rowCount ?? 0) > 0;
  }


  async pruneOldAnomalyEvents(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedPostgresDelete(
        this.pool,
        'anomaly_events',
        'timestamp < $1 AND connection_id = $2',
        [cutoffTimestamp, connectionId],
      );
    }

    return chunkedPostgresDelete(this.pool, 'anomaly_events', 'timestamp < $1', [cutoffTimestamp]);
  }

  async saveCorrelatedGroup(group: StoredCorrelatedGroup, connectionId: string): Promise<string> {
    if (!this.pool) throw new Error('Database not initialized');

    await this.pool.query(
      `INSERT INTO correlated_anomaly_groups (
        correlation_id, timestamp, pattern, severity,
        diagnosis, recommendations, anomaly_count, metric_types,
        source_host, source_port, connection_id, anomaly_ids, scope_id
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      ON CONFLICT (correlation_id) DO UPDATE SET
        diagnosis = EXCLUDED.diagnosis,
        recommendations = EXCLUDED.recommendations,
        anomaly_count = EXCLUDED.anomaly_count,
        anomaly_ids = COALESCE(EXCLUDED.anomaly_ids, correlated_anomaly_groups.anomaly_ids),
        scope_id = COALESCE(correlated_anomaly_groups.scope_id, EXCLUDED.scope_id)`,
      [
        group.correlationId,
        group.timestamp,
        group.pattern,
        group.severity,
        group.diagnosis,
        group.recommendations,
        group.anomalyCount,
        group.metricTypes,
        group.sourceHost || null,
        group.sourcePort || null,
        connectionId,
        group.anomalyIds ?? null,
        group.scopeId ?? null,
      ],
    );

    return group.correlationId;
  }

  async getCorrelatedGroups(
    options: CorrelatedGroupQueryOptions = {},
  ): Promise<StoredCorrelatedGroup[]> {
    if (!this.pool) throw new Error('Database not initialized');

    const conditions: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;

    if (options.connectionId) {
      conditions.push(`connection_id = $${paramIndex++}`);
      params.push(options.connectionId);
    }
    if (options.startTime) {
      conditions.push(`timestamp >= $${paramIndex++}`);
      params.push(options.startTime);
    }
    if (options.endTime) {
      conditions.push(`timestamp <= $${paramIndex++}`);
      params.push(options.endTime);
    }
    if (options.severity) {
      conditions.push(`severity = $${paramIndex++}`);
      params.push(options.severity);
    }
    if (options.pattern) {
      conditions.push(`pattern = $${paramIndex++}`);
      params.push(options.pattern);
    }
    if (options.scope) {
      conditions.push(`(scope_id = $${paramIndex++} OR connection_id = ANY($${paramIndex++}))`);
      params.push(options.scope.id, options.scope.connectionIds);
    }
    if (options.patterns) {
      conditions.push(`pattern = ANY($${paramIndex++})`);
      params.push(options.patterns);
    }
    if (options.involvingConnectionId) {
      const caller = paramIndex++;
      conditions.push(`(connection_id = $${caller} OR EXISTS (
        SELECT 1 FROM anomaly_events member
        WHERE member.correlation_id = correlated_anomaly_groups.correlation_id
          AND member.connection_id = $${caller}
      ))`);
      params.push(options.involvingConnectionId);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = options.limit ?? 50;
    const offset = options.offset ?? 0;

    const result = await this.pool.query(
      `SELECT
        correlation_id, timestamp, pattern, severity,
        diagnosis, recommendations, anomaly_count, metric_types,
        source_host, source_port, connection_id, anomaly_ids, scope_id
      FROM correlated_anomaly_groups
      ${whereClause}
      ORDER BY timestamp DESC, correlation_id DESC
      LIMIT $${paramIndex++} OFFSET $${paramIndex++}`,
      [...params, limit, offset],
    );

    return result.rows.map((row) => this.mappers.mapCorrelatedGroupRow(row));
  }

  async getCorrelatedGroupMembers(
    correlationIds: string[],
    anomalyIds: string[],
    maxPerGroup: number,
    maxRows: number,
  ): Promise<StoredAnomalyEvent[]> {
    if (!this.pool) throw new Error('Database not initialized');
    if (correlationIds.length === 0 && anomalyIds.length === 0) return [];

    const isUuid = (id: string) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);
    const result = await this.pool.query(
      `SELECT
        id, timestamp, metric_type, anomaly_type, severity,
        value, baseline, std_dev, z_score, threshold,
        message, correlation_id, related_metrics, replica_addr, node_addr, node, dedupe_key, commands, event_sequence,
        kind, retry_trigger, fleet_episode_id, cluster_wide, affected_connections, scope_connections, fleet_joined_late,
        resolved, resolved_at, duration_ms,
        source_host, source_port, connection_id, scope_id
      FROM (
        SELECT *, ROW_NUMBER() OVER (
          PARTITION BY COALESCE(correlation_id::text, id::text) ORDER BY timestamp DESC, id DESC
        ) AS group_rank
        FROM anomaly_events
        WHERE correlation_id = ANY($1::uuid[]) OR id = ANY($2::uuid[])
      ) ranked
      WHERE group_rank <= $3
      ORDER BY timestamp DESC, id DESC
      LIMIT $4`,
      [correlationIds, anomalyIds.filter(isUuid), maxPerGroup, maxRows],
    );

    return result.rows.map((row) => this.mappers.mapAnomalyEventRow(row)).reverse();
  }

  async saveIncidentBoundaries(boundaries: StoredIncidentBoundary[]): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');
    if (boundaries.length === 0) return 0;

    const result = await this.pool.query(
      `INSERT INTO incident_boundaries (scope_id, started_at, anomaly_id)
       SELECT * FROM UNNEST($1::text[], $2::bigint[], $3::text[])
       ON CONFLICT DO NOTHING`,
      [
        boundaries.map((b) => b.scopeId),
        boundaries.map((b) => b.startedAt),
        boundaries.map((b) => b.anomalyId),
      ],
    );
    return result.rowCount ?? 0;
  }

  async getIncidentBoundaries(query: IncidentBoundaryQuery): Promise<StoredIncidentBoundary[]> {
    if (!this.pool) throw new Error('Database not initialized');
    if (query.scopeIds?.length === 0) return [];

    const result = await this.pool.query(
      `SELECT boundary.scope_id, boundary.started_at, boundary.anomaly_id,
              e.metric_type, e.connection_id
       FROM (
         SELECT scope_id, started_at, anomaly_id FROM incident_boundaries
         WHERE ($1::text[] IS NULL OR scope_id = ANY($1))
           AND started_at >= $2
           AND ($3::bigint IS NULL OR started_at <= $3)
         UNION ALL
         SELECT b.scope_id, b.started_at, b.anomaly_id
         FROM incident_boundaries b
         JOIN (
           SELECT scope_id, MAX(started_at) AS started_at FROM incident_boundaries
           WHERE ($1::text[] IS NULL OR scope_id = ANY($1)) AND started_at < $2
           GROUP BY scope_id
         ) latest ON b.scope_id = latest.scope_id AND b.started_at = latest.started_at
       ) boundary
       LEFT JOIN anomaly_events e ON e.id = CASE
         WHEN boundary.anomaly_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
         THEN boundary.anomaly_id::uuid
       END
       ORDER BY boundary.started_at ASC, boundary.anomaly_id ASC`,
      [query.scopeIds ?? null, query.startTime, query.endTime ?? null],
    );
    return result.rows.map(toIncidentBoundary);
  }

  async pruneOldIncidentBoundaries(cutoffTimestamp: number): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');
    return chunkedPostgresDelete(this.pool, 'incident_boundaries', 'started_at < $1', [
      cutoffTimestamp,
    ]);
  }

  async pruneOldCorrelatedGroups(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedPostgresDelete(
        this.pool,
        'correlated_anomaly_groups',
        'timestamp < $1 AND connection_id = $2',
        [cutoffTimestamp, connectionId],
      );
    }

    return chunkedPostgresDelete(this.pool, 'correlated_anomaly_groups', 'timestamp < $1', [
      cutoffTimestamp,
    ]);
  }

  async saveKeyPatternSnapshots(
    snapshots: KeyPatternSnapshot[],
    connectionId: string,
  ): Promise<number> {
    if (!this.pool || snapshots.length === 0) return 0;

    const values: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;

    for (const snapshot of snapshots) {
      values.push(
        `($${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++})`,
      );
      params.push(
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
        connectionId,
        snapshot.db ?? 0,
      );
    }

    await this.pool.query(
      `
      INSERT INTO key_pattern_snapshots (
        id, timestamp, pattern, key_count, sampled_key_count,
        keys_with_ttl, keys_expiring_soon, total_memory_bytes,
        avg_memory_bytes, max_memory_bytes, avg_access_frequency,
        hot_key_count, cold_key_count, avg_idle_time_seconds,
        stale_key_count, avg_ttl_seconds, min_ttl_seconds, max_ttl_seconds, connection_id, db
      ) VALUES ${values.join(', ')}
    `,
      params,
    );

    return snapshots.length;
  }

  async getKeyPatternSnapshots(
    options: KeyPatternQueryOptions = {},
  ): Promise<KeyPatternSnapshot[]> {
    if (!this.pool) throw new Error('Database not initialized');

    const conditions: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;

    if (options.connectionId) {
      conditions.push(`connection_id = $${paramIndex++}`);
      params.push(options.connectionId);
    }
    if (options.startTime) {
      conditions.push(`timestamp >= $${paramIndex++}`);
      params.push(options.startTime);
    }
    if (options.endTime) {
      conditions.push(`timestamp <= $${paramIndex++}`);
      params.push(options.endTime);
    }
    if (options.pattern) {
      conditions.push(`pattern = $${paramIndex++}`);
      params.push(options.pattern);
    }
    if (options.db !== undefined) {
      conditions.push(`db = $${paramIndex++}`);
      params.push(options.db);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;

    if (options.db !== undefined) {
      const result = await this.pool.query(
        `
        SELECT * FROM key_pattern_snapshots
        ${whereClause}
        ORDER BY timestamp DESC, db ASC, pattern ASC
        LIMIT $${paramIndex++} OFFSET $${paramIndex++}
      `,
        [...params, limit, offset],
      );
      return result.rows.map((row) => this.mappers.mapKeyPatternSnapshotRow(row));
    }

    // Without a db filter the limit applies PER logical database, not
    // globally: rows sort db0-first within a collection, so a global limit
    // would let a pattern-heavy db0 fill the page and hide later databases
    // from the all-databases view. A LATERAL join runs one LIMITed,
    // early-terminating scan of the (connection_id, db, timestamp) index per
    // populated database rather than a ROW_NUMBER() window, which would have
    // to number and sort the connection's full snapshot history on every
    // request — including the web's 60s patterns poll.
    //
    // The database list itself is enumerated with a loose index scan (one
    // MIN(db) seek per populated database via the recursive CTE): Postgres
    // has no skip scan, so a plain SELECT DISTINCT db would still walk every
    // index entry for the connection — O(history) on every request.
    const result = await this.pool.query(
      `
      ${populatedDbsCte(whereClause)}
      SELECT s.* FROM (
        SELECT db FROM dbs WHERE db IS NOT NULL
      ) d
      CROSS JOIN LATERAL (
        SELECT * FROM key_pattern_snapshots
        ${whereClause ? `${whereClause} AND` : 'WHERE'} db = d.db
        ORDER BY timestamp DESC, pattern ASC
        LIMIT $${paramIndex++}
      ) s
      ORDER BY s.timestamp DESC, s.db ASC, s.pattern ASC
      OFFSET $${paramIndex++}
    `,
      [...params, limit, offset],
    );

    return result.rows.map((row) => this.mappers.mapKeyPatternSnapshotRow(row));
  }

  async getKeyAnalyticsSummary(
    startTime?: number,
    endTime?: number,
    connectionId?: string,
    db?: number,
  ): Promise<KeyAnalyticsSummary | null> {
    if (!this.pool) throw new Error('Database not initialized');

    const conditions: string[] = [];
    const params: (number | string)[] = [];
    let paramIndex = 1;

    if (connectionId) {
      conditions.push(`connection_id = $${paramIndex++}`);
      params.push(connectionId);
    }
    if (startTime) {
      conditions.push(`timestamp >= $${paramIndex++}`);
      params.push(startTime);
    }
    if (endTime) {
      conditions.push(`timestamp <= $${paramIndex++}`);
      params.push(endTime);
    }
    if (db !== undefined) {
      conditions.push(`db = $${paramIndex++}`);
      params.push(db);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    // Aggregate over the latest snapshot per (pattern, logical database): per
    // db, not per pattern, because a partial collection (one db scanned, a
    // sibling's scan failed) moves the pattern's newest timestamp forward for
    // only some databases — pinning one MAX(timestamp) per pattern would
    // silently drop the sibling's last row and undercount headline totals.
    // The latest rows are selected by JOINing a grouped subquery rather than
    // expanding each (pattern, db, timestamp) triple into an OR term with
    // three bind parameters — that expansion scales with patterns x databases
    // and can exceed the engine's bind-parameter limit (65535 for Postgres).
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
      ${connectionId ? `WHERE s.connection_id = $${paramIndex++}` : ''}
    `;
    const latestParams = connectionId ? [...params, connectionId] : params;

    const summaryResult = await this.pool.query(
      `
      SELECT
        COUNT(DISTINCT s.pattern) as total_patterns,
        SUM(s.key_count) as total_keys,
        SUM(s.total_memory_bytes) as total_memory_bytes,
        SUM(s.stale_key_count) as stale_key_count,
        SUM(s.hot_key_count) as hot_key_count,
        SUM(s.cold_key_count) as cold_key_count,
        SUM(s.keys_expiring_soon) as keys_expiring_soon
      ${latestJoin}
    `,
      latestParams,
    );

    const summary = summaryResult.rows[0];

    if (!summary || !parseInt(summary.total_patterns)) return null;

    const patternRowsResult = await this.pool.query(
      `
      SELECT
        s.pattern,
        SUM(s.key_count) as key_count,
        SUM(s.total_memory_bytes) as total_memory_bytes,
        SUM(s.stale_key_count) as stale_key_count,
        SUM(s.hot_key_count) as hot_key_count,
        SUM(s.cold_key_count) as cold_key_count,
        SUM(s.sampled_key_count) as sampled_key_count,
        SUM(s.avg_memory_bytes::bigint * s.sampled_key_count) as weighted_avg_memory
      ${latestJoin}
      GROUP BY s.pattern
    `,
      latestParams,
    );

    const byPattern: Record<string, any> = {};
    for (const row of patternRowsResult.rows) {
      const sampledKeyCount = parseInt(row.sampled_key_count) || 0;
      byPattern[row.pattern] = {
        keyCount: parseInt(row.key_count) || 0,
        memoryBytes: parseInt(row.total_memory_bytes) || 0,
        avgMemoryBytes:
          sampledKeyCount > 0 ? Math.round(parseInt(row.weighted_avg_memory) / sampledKeyCount) : 0,
        staleCount: row.stale_key_count == null ? null : parseInt(row.stale_key_count),
        hotCount: row.hot_key_count == null ? 0 : parseInt(row.hot_key_count),
        coldCount: row.cold_key_count == null ? 0 : parseInt(row.cold_key_count),
      };
    }

    const timeRangeResult = await this.pool.query(
      `
      SELECT MIN(timestamp) as earliest, MAX(timestamp) as latest
      FROM key_pattern_snapshots ${whereClause}
    `,
      params,
    );

    const timeRange =
      timeRangeResult.rows[0].earliest !== null && timeRangeResult.rows[0].latest !== null
        ? {
            earliest: parseInt(timeRangeResult.rows[0].earliest),
            latest: parseInt(timeRangeResult.rows[0].latest),
          }
        : null;

    return {
      totalPatterns: parseInt(summary.total_patterns) || 0,
      totalKeys: parseInt(summary.total_keys) || 0,
      totalMemoryBytes: parseInt(summary.total_memory_bytes) || 0,
      staleKeyCount: summary.stale_key_count == null ? null : parseInt(summary.stale_key_count),
      hotKeyCount: parseInt(summary.hot_key_count) || 0,
      coldKeyCount: parseInt(summary.cold_key_count) || 0,
      keysExpiringSoon: parseInt(summary.keys_expiring_soon) || 0,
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
    if (!this.pool) throw new Error('Database not initialized');

    const conditions = ['pattern = $1', 'timestamp >= $2', 'timestamp <= $3'];
    const params: any[] = [pattern, startTime, endTime];

    if (connectionId) {
      params.push(connectionId);
      conditions.push(`connection_id = $${params.length}`);
    }
    if (db !== undefined) {
      params.push(db);
      conditions.push(`db = $${params.length}`);
    }

    // One collection writes one row per logical database; aggregate them per
    // timestamp so an unfiltered trend stays a single series. When no
    // connectionId is given, also group by connection_id so trends from
    // different connections aren't merged into one series.
    const groupBy = connectionId ? 'timestamp' : 'timestamp, connection_id';
    const result = await this.pool.query(
      `
      SELECT
        timestamp,
        SUM(key_count) as key_count,
        SUM(total_memory_bytes) as total_memory_bytes,
        SUM(stale_key_count) as stale_key_count
      FROM key_pattern_snapshots
      WHERE ${conditions.join(' AND ')}
      GROUP BY ${groupBy}
      ORDER BY timestamp ASC
    `,
      params,
    );

    return result.rows.map((row) => ({
      timestamp: parseInt(row.timestamp),
      keyCount: parseInt(row.key_count) || 0,
      memoryBytes: parseInt(row.total_memory_bytes) || 0,
      staleCount: row.stale_key_count == null ? 0 : parseInt(row.stale_key_count),
    }));
  }

  async pruneOldKeyPatternSnapshots(
    cutoffTimestamp: number,
    connectionId?: string,
  ): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedPostgresDelete(
        this.pool,
        'key_pattern_snapshots',
        'timestamp < $1 AND connection_id = $2',
        [cutoffTimestamp, connectionId],
      );
    }

    return chunkedPostgresDelete(this.pool, 'key_pattern_snapshots', 'timestamp < $1', [
      cutoffTimestamp,
    ]);
  }

  async saveHotKeys(entries: HotKeyEntry[], connectionId: string): Promise<number> {
    if (!this.pool || entries.length === 0) return 0;

    const values: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;

    for (const entry of entries) {
      values.push(
        `($${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++})`,
      );
      params.push(
        entry.id,
        entry.keyName,
        connectionId,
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

    await this.pool.query(
      `
      INSERT INTO hot_key_stats (
        id, key_name, connection_id, captured_at, signal_type,
        freq_score, idle_seconds, memory_bytes, cardinality, key_type, ttl, rank, db
      ) VALUES ${values.join(', ')}
    `,
      params,
    );

    return entries.length;
  }

  async getHotKeys(options: HotKeyQueryOptions = {}): Promise<HotKeyEntry[]> {
    if (!this.pool) throw new Error('Database not initialized');

    // Default to access signals so legacy callers never surface cardinality (largest-key) rows.
    const signalTypes = options.signalTypes ?? ['lfu', 'idletime'];

    const conditions: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;

    const signalPlaceholders = signalTypes.map(() => `$${paramIndex++}`).join(', ');
    conditions.push(`signal_type IN (${signalPlaceholders})`);
    params.push(...signalTypes);
    if (options.connectionId) {
      conditions.push(`connection_id = $${paramIndex++}`);
      params.push(options.connectionId);
    }
    if (options.startTime) {
      conditions.push(`captured_at >= $${paramIndex++}`);
      params.push(options.startTime);
    }
    if (options.endTime) {
      conditions.push(`captured_at <= $${paramIndex++}`);
      params.push(options.endTime);
    }
    if (options.db !== undefined) {
      conditions.push(`db = $${paramIndex++}`);
      params.push(options.db);
    }
    if (options.latest || options.oldest) {
      const agg = options.latest ? 'MAX' : 'MIN';
      const subSignalPlaceholders = signalTypes.map(() => `$${paramIndex++}`).join(', ');
      const subConditions: string[] = [`signal_type IN (${subSignalPlaceholders})`];
      params.push(...signalTypes);
      if (options.connectionId) {
        subConditions.push(`connection_id = $${paramIndex++}`);
        params.push(options.connectionId);
      }
      if (options.startTime) {
        subConditions.push(`captured_at >= $${paramIndex++}`);
        params.push(options.startTime);
      }
      if (options.endTime) {
        subConditions.push(`captured_at <= $${paramIndex++}`);
        params.push(options.endTime);
      }
      if (options.db !== undefined) {
        subConditions.push(`db = $${paramIndex++}`);
        params.push(options.db);
      }
      const subWhere = subConditions.length > 0 ? `WHERE ${subConditions.join(' AND ')}` : '';
      conditions.push(`captured_at = (SELECT ${agg}(captured_at) FROM hot_key_stats ${subWhere})`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = options.limit ?? 50;
    const offset = options.offset ?? 0;

    const result = await this.pool.query(
      `
      SELECT id, key_name, connection_id, captured_at, signal_type,
             freq_score, idle_seconds, memory_bytes, cardinality, key_type, ttl, rank, db
      FROM hot_key_stats
      ${whereClause}
      ORDER BY captured_at DESC, rank ASC
      LIMIT $${paramIndex++} OFFSET $${paramIndex++}
    `,
      [...params, limit, offset],
    );

    return result.rows.map((row: any) => ({
      id: row.id,
      keyName: row.key_name,
      connectionId: row.connection_id,
      capturedAt: parseInt(row.captured_at),
      signalType: row.signal_type,
      freqScore: row.freq_score ?? undefined,
      idleSeconds: row.idle_seconds ?? undefined,
      // BIGINT: the pg driver returns int8 as a string, which violates the
      // HotKeyEntry number contract and made relational comparisons on
      // memoryBytes lexicographic downstream.
      memoryBytes: row.memory_bytes != null ? parseInt(row.memory_bytes) : undefined,
      cardinality: row.cardinality != null ? parseInt(row.cardinality) : undefined,
      keyType: row.key_type ?? undefined,
      ttl: row.ttl ?? undefined,
      rank: row.rank,
      db: row.db ?? 0,
    }));
  }

  async getKeyAnalyticsDatabases(connectionId?: string): Promise<number[]> {
    if (!this.pool) throw new Error('Database not initialized');

    // Loose index scan (one MIN(db) seek per populated database): this is
    // polled every 60s per open Key Analytics tab, and a plain DISTINCT would
    // walk every index entry for the connection on each poll (Postgres has no
    // skip scan for DISTINCT over an index prefix).
    const where = connectionId ? 'WHERE connection_id = $1' : '';
    const params = connectionId ? [connectionId] : [];
    const result = await this.pool.query(
      `
      ${populatedDbsCte(where)}
      SELECT db FROM dbs WHERE db IS NOT NULL ORDER BY db ASC
    `,
      params,
    );
    return result.rows.map((row: { db: number | null }) => row.db ?? 0);
  }

  async getHotKeyDatabases(connectionId?: string): Promise<number[]> {
    if (!this.pool) throw new Error('Database not initialized');

    // Distinct logical databases present in hot_key_stats (where composite/
    // hot-key rows live, unlike key_pattern_snapshots which can diverge). Plain
    // DISTINCT: backs only the infrequent composite endpoint.
    const where = connectionId ? 'WHERE connection_id = $1' : '';
    const params = connectionId ? [connectionId] : [];
    const result = await this.pool.query(
      `SELECT DISTINCT db FROM hot_key_stats ${where} ORDER BY db ASC`,
      params,
    );
    return result.rows.map((row: { db: number | null }) => row.db ?? 0);
  }

  async pruneOldHotKeys(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedPostgresDelete(
        this.pool,
        'hot_key_stats',
        'captured_at < $1 AND connection_id = $2',
        [cutoffTimestamp, connectionId],
      );
    }

    return chunkedPostgresDelete(this.pool, 'hot_key_stats', 'captured_at < $1', [cutoffTimestamp]);
  }

  async getSettings(): Promise<AppSettings | null> {
    if (!this.pool) throw new Error('Database not initialized');

    const result = await this.pool.query('SELECT * FROM app_settings WHERE id = 1');

    if (result.rows.length === 0) {
      return null;
    }

    return this.mappers.mapSettingsRow(result.rows[0]);
  }

  async saveSettings(settings: AppSettings): Promise<AppSettings> {
    if (!this.pool) throw new Error('Database not initialized');

    const now = Date.now();
    await this.pool.query(
      `INSERT INTO app_settings (
        id, audit_poll_interval_ms, client_analytics_poll_interval_ms,
        anomaly_poll_interval_ms, anomaly_cache_ttl_ms, anomaly_prometheus_interval_ms,
        throughput_forecasting_enabled, throughput_forecasting_default_rolling_window_ms, throughput_forecasting_default_alert_threshold_ms,
        inference_sla_config, anomaly_detector_config, local_retention_days,
        updated_at, created_at
      ) VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      ON CONFLICT(id) DO UPDATE SET
        audit_poll_interval_ms = EXCLUDED.audit_poll_interval_ms,
        client_analytics_poll_interval_ms = EXCLUDED.client_analytics_poll_interval_ms,
        anomaly_poll_interval_ms = EXCLUDED.anomaly_poll_interval_ms,
        anomaly_cache_ttl_ms = EXCLUDED.anomaly_cache_ttl_ms,
        anomaly_prometheus_interval_ms = EXCLUDED.anomaly_prometheus_interval_ms,
        throughput_forecasting_enabled = EXCLUDED.throughput_forecasting_enabled,
        throughput_forecasting_default_rolling_window_ms = EXCLUDED.throughput_forecasting_default_rolling_window_ms,
        throughput_forecasting_default_alert_threshold_ms = EXCLUDED.throughput_forecasting_default_alert_threshold_ms,
        inference_sla_config = EXCLUDED.inference_sla_config,
        anomaly_detector_config = EXCLUDED.anomaly_detector_config,
        local_retention_days = EXCLUDED.local_retention_days,
        updated_at = EXCLUDED.updated_at`,
      [
        settings.auditPollIntervalMs,
        settings.clientAnalyticsPollIntervalMs,
        settings.anomalyPollIntervalMs,
        settings.anomalyCacheTtlMs,
        settings.anomalyPrometheusIntervalMs,
        settings.metricForecastingEnabled,
        settings.metricForecastingDefaultRollingWindowMs,
        settings.metricForecastingDefaultAlertThresholdMs,
        JSON.stringify(settings.inferenceSlaConfig ?? {}),
        JSON.stringify(settings.anomalyDetectorConfig ?? {}),
        settings.localRetentionDays ?? null,
        now,
        settings.createdAt || now,
      ],
    );

    const saved = await this.getSettings();
    if (!saved) {
      throw new Error('Failed to save settings');
    }
    return saved;
  }

  async updateSettings(updates: Partial<AppSettings>): Promise<AppSettings> {
    if (!this.pool) throw new Error('Database not initialized');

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
    if (!this.pool) throw new Error('Database not initialized');
    return this.webhookRepo.createWebhook(webhook);
  }

  async getWebhook(id: string): Promise<Webhook | null> {
    if (!this.pool) throw new Error('Database not initialized');
    return this.webhookRepo.getWebhook(id);
  }

  async getWebhooksByInstance(connectionId?: string): Promise<Webhook[]> {
    if (!this.pool) throw new Error('Database not initialized');
    return this.webhookRepo.getWebhooksByInstance(connectionId);
  }

  async getWebhooksByEvent(event: WebhookEventType, connectionId?: string): Promise<Webhook[]> {
    if (!this.pool) throw new Error('Database not initialized');
    return this.webhookRepo.getWebhooksByEvent(event, connectionId);
  }

  async getScopedWebhooksByEvent(event: WebhookEventType): Promise<Webhook[]> {
    if (!this.pool) throw new Error('Database not initialized');
    return this.webhookRepo.getScopedWebhooksByEvent(event);
  }

  async updateWebhook(
    id: string,
    updates: Partial<Omit<Webhook, 'id' | 'createdAt' | 'updatedAt'>>,
  ): Promise<Webhook | null> {
    if (!this.pool) throw new Error('Database not initialized');
    return this.webhookRepo.updateWebhook(id, updates);
  }

  async deleteWebhook(id: string): Promise<boolean> {
    if (!this.pool) throw new Error('Database not initialized');
    return this.webhookRepo.deleteWebhook(id);
  }

  async createDelivery(
    delivery: Omit<WebhookDelivery, 'id' | 'createdAt'>,
  ): Promise<WebhookDelivery> {
    if (!this.pool) throw new Error('Database not initialized');
    return this.webhookRepo.createDelivery(delivery);
  }

  async getDelivery(id: string): Promise<WebhookDelivery | null> {
    if (!this.pool) throw new Error('Database not initialized');
    return this.webhookRepo.getDelivery(id);
  }

  async getDeliveriesByWebhook(
    webhookId: string,
    limit: number = 50,
    offset: number = 0,
  ): Promise<WebhookDelivery[]> {
    if (!this.pool) throw new Error('Database not initialized');
    return this.webhookRepo.getDeliveriesByWebhook(webhookId, limit, offset);
  }

  async updateDelivery(
    id: string,
    updates: Partial<Omit<WebhookDelivery, 'id' | 'webhookId' | 'createdAt'>>,
  ): Promise<boolean> {
    if (!this.pool) throw new Error('Database not initialized');
    return this.webhookRepo.updateDelivery(id, updates);
  }

  async getRetriableDeliveries(
    limit: number = 100,
    connectionId?: string,
  ): Promise<WebhookDelivery[]> {
    if (!this.pool) throw new Error('Database not initialized');
    return this.webhookRepo.getRetriableDeliveries(limit, connectionId);
  }

  async pruneOldDeliveries(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');
    return this.webhookRepo.pruneOldDeliveries(cutoffTimestamp, connectionId);
  }

  // Slow Log Methods
  async saveSlowLogEntries(entries: StoredSlowLogEntry[], connectionId: string): Promise<number> {
    if (!this.pool || entries.length === 0) return 0;
    return this.slowlogRepo.saveSlowLogEntries(entries, connectionId);
  }

  async getSlowLogEntries(options: SlowLogQueryOptions = {}): Promise<StoredSlowLogEntry[]> {
    if (!this.pool) throw new Error('Database not initialized');
    return this.slowlogRepo.getSlowLogEntries(options);
  }

  async getLatestSlowLogId(connectionId?: string, source?: LogSource): Promise<number | null> {
    if (!this.pool) throw new Error('Database not initialized');
    return this.slowlogRepo.getLatestSlowLogId(connectionId, source);
  }

  async pruneOldSlowLogEntries(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');
    return this.slowlogRepo.pruneOldSlowLogEntries(cutoffTimestamp, connectionId);
  }

  // Command Log Methods (Valkey-specific)
  async saveCommandLogEntries(
    entries: StoredCommandLogEntry[],
    connectionId: string,
  ): Promise<number> {
    if (!this.pool || entries.length === 0) return 0;

    const values: any[] = [];
    const placeholders: string[] = [];
    let paramIndex = 1;

    for (const entry of entries) {
      placeholders.push(`(
        $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++},
        $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++},
        $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}
      )`);
      values.push(
        entry.id,
        entry.timestamp,
        entry.duration,
        entry.command,
        entry.clientAddress || '',
        entry.clientName || '',
        entry.type,
        entry.capturedAt,
        entry.sourceHost,
        entry.sourcePort,
        entry.sourceRunId ?? '',
        connectionId,
      );
    }

    const query = `
      INSERT INTO command_log_entries (
        commandlog_id, timestamp, duration, command,
        client_address, client_name, log_type, captured_at, source_host, source_port, source_run_id, connection_id
      ) VALUES ${placeholders.join(', ')}
      ON CONFLICT DO NOTHING
    `;

    const result = await this.pool.query(query, values);
    return result.rowCount ?? 0;
  }

  async getCommandLogEntries(
    options: CommandLogQueryOptions = {},
  ): Promise<StoredCommandLogEntry[]> {
    if (!this.pool) throw new Error('Database not initialized');

    const conditions: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;

    if (options.connectionId) {
      conditions.push(`connection_id = $${paramIndex++}`);
      params.push(options.connectionId);
    }
    if (options.startTime) {
      conditions.push(`timestamp >= $${paramIndex++}`);
      params.push(options.startTime);
    }
    if (options.endTime) {
      conditions.push(`timestamp <= $${paramIndex++}`);
      params.push(options.endTime);
    }
    if (options.command) {
      conditions.push(`command[1] ILIKE $${paramIndex++}`);
      params.push(`%${options.command}%`);
    }
    if (options.clientName) {
      conditions.push(`client_name ILIKE $${paramIndex++}`);
      params.push(`%${options.clientName}%`);
    }
    if (options.type) {
      conditions.push(`log_type = $${paramIndex++}`);
      params.push(options.type);
    }
    if (options.minDuration) {
      conditions.push(`duration >= $${paramIndex++}`);
      params.push(options.minDuration);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;

    // `magnitude` returns the worst offenders first (top-N by duration, µs for
    // slow / bytes for large-*); default `recent` is newest-first.
    const orderBy =
      options.sortBy === 'magnitude'
        ? 'ORDER BY duration DESC, timestamp DESC'
        : 'ORDER BY timestamp DESC';
    const result = await this.pool.query(
      `SELECT
        commandlog_id, timestamp, duration, command,
        client_address, client_name, log_type, captured_at, source_host, source_port, source_run_id, connection_id
      FROM command_log_entries
      ${whereClause}
      ${orderBy}
      LIMIT $${paramIndex++} OFFSET $${paramIndex++}`,
      [...params, limit, offset],
    );

    return result.rows.map((row) => this.mappers.mapCommandLogEntryRow(row));
  }

  async getLatestCommandLogId(type: CommandLogType, connectionId?: string, source?: LogSource): Promise<number | null> {
    if (!this.pool) throw new Error('Database not initialized');

    const conditions: string[] = [];
    const params: unknown[] = [];
    const add = (sql: string, value: unknown) => {
      params.push(value);
      conditions.push(sql.replace('?', `$${params.length}`));
    };
    add('log_type = ?', type);
    if (connectionId) add('connection_id = ?', connectionId);
    if (source) {
      add('source_run_id = ?', source.runId ?? '');
      if (!source.runId) {
        add('source_host = ?', source.host);
        add('source_port = ?', source.port);
      }
    }
    const where = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
    const result = await this.pool.query(
      `SELECT MAX(commandlog_id) as max_id FROM command_log_entries${where}`,
      params,
    );
    const maxId = result.rows[0]?.max_id;
    return maxId !== null && maxId !== undefined ? Number(maxId) : null;
  }

  async hasRunIdLogEntries(connectionId: string): Promise<boolean> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      `SELECT EXISTS (SELECT 1 FROM slow_log_entries WHERE connection_id = $1 AND source_run_id <> '')
           OR EXISTS (SELECT 1 FROM command_log_entries WHERE connection_id = $1 AND source_run_id <> '') AS found`,
      [connectionId],
    );
    return result.rows[0]?.found === true;
  }

  async pruneOldCommandLogEntries(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedPostgresDelete(
        this.pool,
        'command_log_entries',
        'captured_at < $1 AND connection_id = $2',
        [cutoffTimestamp, connectionId],
      );
    }

    return chunkedPostgresDelete(this.pool, 'command_log_entries', 'captured_at < $1', [
      cutoffTimestamp,
    ]);
  }

  // Latency Snapshot Methods
  async saveLatencySnapshots(
    snapshots: StoredLatencySnapshot[],
    connectionId: string,
  ): Promise<number> {
    if (!this.pool || snapshots.length === 0) return 0;

    const values: any[] = [];
    const placeholders: string[] = [];
    let paramIndex = 1;

    for (const snapshot of snapshots) {
      placeholders.push(`(
        $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++}
      )`);
      values.push(
        snapshot.id,
        snapshot.timestamp,
        snapshot.eventName,
        snapshot.latestEventTimestamp,
        snapshot.maxLatency,
        connectionId,
      );
    }

    const query = `
      INSERT INTO latency_snapshots (
        id, timestamp, event_name, latest_event_timestamp, max_latency, connection_id
      ) VALUES ${placeholders.join(', ')}
    `;

    const result = await this.pool.query(query, values);
    return result.rowCount ?? 0;
  }

  async getLatencySnapshots(
    options: LatencySnapshotQueryOptions = {},
  ): Promise<StoredLatencySnapshot[]> {
    if (!this.pool) throw new Error('Database not initialized');

    const conditions: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;

    if (options.connectionId) {
      conditions.push(`connection_id = $${paramIndex++}`);
      params.push(options.connectionId);
    }
    if (options.startTime) {
      conditions.push(`timestamp >= $${paramIndex++}`);
      params.push(options.startTime);
    }
    if (options.endTime) {
      conditions.push(`timestamp <= $${paramIndex++}`);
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
      LIMIT $${paramIndex++} OFFSET $${paramIndex++}
    `;
    params.push(limit, offset);

    const result = await this.pool.query(query, params);
    return result.rows.map((row: any) => ({
      id: row.id,
      timestamp: Number(row.timestamp),
      eventName: row.event_name,
      latestEventTimestamp: Number(row.latest_event_timestamp),
      maxLatency: Number(row.max_latency),
      connectionId: row.connection_id,
    }));
  }

  async pruneOldLatencySnapshots(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedPostgresDelete(
        this.pool,
        'latency_snapshots',
        'timestamp < $1 AND connection_id = $2',
        [cutoffTimestamp, connectionId],
      );
    }

    return chunkedPostgresDelete(this.pool, 'latency_snapshots', 'timestamp < $1', [
      cutoffTimestamp,
    ]);
  }

  // Latency Histogram Methods
  async saveLatencyHistogram(
    histogram: StoredLatencyHistogram,
    connectionId: string,
  ): Promise<number> {
    if (!this.pool) return 0;

    const result = await this.pool.query(
      `INSERT INTO latency_histograms (id, timestamp, histogram_data, connection_id)
       VALUES ($1, $2, $3, $4)`,
      [histogram.id, histogram.timestamp, JSON.stringify(histogram.data), connectionId],
    );
    return result.rowCount ?? 0;
  }

  async getLatencyHistograms(
    options: { connectionId?: string; startTime?: number; endTime?: number; limit?: number } = {},
  ): Promise<StoredLatencyHistogram[]> {
    if (!this.pool) throw new Error('Database not initialized');

    const conditions: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;

    if (options.connectionId) {
      conditions.push(`connection_id = $${paramIndex++}`);
      params.push(options.connectionId);
    }
    if (options.startTime) {
      conditions.push(`timestamp >= $${paramIndex++}`);
      params.push(options.startTime);
    }
    if (options.endTime) {
      conditions.push(`timestamp <= $${paramIndex++}`);
      params.push(options.endTime);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = options.limit ?? 1;

    const query = `
      SELECT id, timestamp, histogram_data, connection_id
      FROM latency_histograms
      ${whereClause}
      ORDER BY timestamp DESC
      LIMIT $${paramIndex++}
    `;
    params.push(limit);

    const result = await this.pool.query(query, params);
    return result.rows.map((row: any) => ({
      id: row.id,
      timestamp: Number(row.timestamp),
      data:
        typeof row.histogram_data === 'string'
          ? JSON.parse(row.histogram_data)
          : row.histogram_data,
      connectionId: row.connection_id,
    }));
  }

  async pruneOldLatencyHistograms(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedPostgresDelete(
        this.pool,
        'latency_histograms',
        'timestamp < $1 AND connection_id = $2',
        [cutoffTimestamp, connectionId],
      );
    }

    return chunkedPostgresDelete(this.pool, 'latency_histograms', 'timestamp < $1', [
      cutoffTimestamp,
    ]);
  }

  // Memory Snapshot Methods
  async saveMemorySnapshots(
    snapshots: StoredMemorySnapshot[],
    connectionId: string,
  ): Promise<number> {
    if (!this.pool || snapshots.length === 0) return 0;

    const values: any[] = [];
    const placeholders: string[] = [];
    let paramIndex = 1;

    for (const snapshot of snapshots) {
      placeholders.push(`(
        $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++},
        $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++},
        $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++},
        $${paramIndex++}, $${paramIndex++}, $${paramIndex++}, $${paramIndex++},
        $${paramIndex++}
      )`);
      values.push(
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
        connectionId,
      );
    }

    const query = `
      INSERT INTO memory_snapshots (
        id, timestamp, used_memory, used_memory_rss, used_memory_peak,
        mem_fragmentation_ratio, maxmemory, allocator_frag_ratio,
        ops_per_sec, cpu_sys, cpu_user, io_threaded_reads, io_threaded_writes,
        connected_clients, maxclients, total_keys, connection_id
      ) VALUES ${placeholders.join(', ')}
    `;

    const result = await this.pool.query(query, values);
    return result.rowCount ?? 0;
  }

  async getMemorySnapshots(
    options: MemorySnapshotQueryOptions = {},
  ): Promise<StoredMemorySnapshot[]> {
    if (!this.pool) throw new Error('Database not initialized');

    const conditions: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;

    if (options.connectionId) {
      conditions.push(`connection_id = $${paramIndex++}`);
      params.push(options.connectionId);
    }
    if (options.startTime) {
      conditions.push(`timestamp >= $${paramIndex++}`);
      params.push(options.startTime);
    }
    if (options.endTime) {
      conditions.push(`timestamp <= $${paramIndex++}`);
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
      LIMIT $${paramIndex++} OFFSET $${paramIndex++}
    `;
    params.push(limit, offset);

    const result = await this.pool.query(query, params);
    return result.rows.map((row: any) => ({
      id: row.id,
      timestamp: Number(row.timestamp),
      usedMemory: Number(row.used_memory),
      usedMemoryRss: row.used_memory_rss === null ? null : Number(row.used_memory_rss),
      usedMemoryPeak: row.used_memory_peak === null ? null : Number(row.used_memory_peak),
      memFragmentationRatio:
        row.mem_fragmentation_ratio === null ? null : Number(row.mem_fragmentation_ratio),
      maxmemory: Number(row.maxmemory),
      allocatorFragRatio:
        row.allocator_frag_ratio === null ? null : Number(row.allocator_frag_ratio),
      opsPerSec: Number(row.ops_per_sec ?? 0),
      cpuSys: Number(row.cpu_sys ?? 0),
      cpuUser: Number(row.cpu_user ?? 0),
      ioThreadedReads: row.io_threaded_reads === null ? null : Number(row.io_threaded_reads),
      ioThreadedWrites: row.io_threaded_writes === null ? null : Number(row.io_threaded_writes),
      connectedClients: row.connected_clients === null ? null : Number(row.connected_clients),
      maxclients: row.maxclients === null ? null : Number(row.maxclients),
      totalKeys: row.total_keys === null ? null : Number(row.total_keys),
      connectionId: row.connection_id,
    }));
  }

  async pruneOldMemorySnapshots(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedPostgresDelete(
        this.pool,
        'memory_snapshots',
        'timestamp < $1 AND connection_id = $2',
        [cutoffTimestamp, connectionId],
      );
    }

    return chunkedPostgresDelete(this.pool, 'memory_snapshots', 'timestamp < $1', [
      cutoffTimestamp,
    ]);
  }

  async saveScalingReadinessScore(score: StoredScalingReadinessScore): Promise<void> {
    if (!this.pool) throw new Error('Database not initialized');
    await this.pool.query(
      `INSERT INTO scaling_readiness_scores
        (id, connection_id, timestamp, score, band, binding_dimension, dimensions)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        score.id,
        score.connectionId,
        score.timestamp,
        score.score,
        score.band,
        score.bindingDimension,
        JSON.stringify(score.dimensions),
      ],
    );
  }

  async getScalingReadinessScores(
    query: ScalingReadinessScoreQuery,
  ): Promise<StoredScalingReadinessScore[]> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      `SELECT * FROM (
         SELECT * FROM scaling_readiness_scores
         WHERE connection_id = $1 AND timestamp >= $2 AND timestamp <= $3
         ORDER BY timestamp DESC LIMIT $4
       ) AS recent ORDER BY timestamp ASC`,
      [
        query.connectionId,
        query.from ?? 0,
        query.to ?? Number.MAX_SAFE_INTEGER,
        query.limit ?? 2000,
      ],
    );
    return result.rows.map((r) => ({
      id: r.id,
      connectionId: r.connection_id,
      timestamp: Number(r.timestamp),
      score: r.score,
      band: r.band,
      bindingDimension: r.binding_dimension,
      dimensions: (typeof r.dimensions === 'string'
        ? JSON.parse(r.dimensions)
        : r.dimensions) as ReadinessDimension[],
    }));
  }

  async pruneOldScalingReadinessScores(
    cutoffTimestamp: number,
    connectionId?: string,
  ): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedPostgresDelete(
        this.pool,
        'scaling_readiness_scores',
        'timestamp < $1 AND connection_id = $2',
        [cutoffTimestamp, connectionId],
      );
    }

    return chunkedPostgresDelete(this.pool, 'scaling_readiness_scores', 'timestamp < $1', [
      cutoffTimestamp,
    ]);
  }

  async getScalingReadinessSettings(
    connectionId: string,
  ): Promise<ScalingReadinessSettings | null> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      'SELECT * FROM scaling_readiness_settings WHERE connection_id = $1',
      [connectionId],
    );
    if (result.rows.length === 0) return null;
    const row = result.rows[0];
    return {
      connectionId: row.connection_id,
      alertEnabled: row.alert_enabled,
      alertThreshold: row.alert_threshold,
      updatedAt: Number(row.updated_at),
    };
  }

  async saveScalingReadinessSettings(
    settings: ScalingReadinessSettings,
  ): Promise<ScalingReadinessSettings> {
    if (!this.pool) throw new Error('Database not initialized');
    await this.pool.query(
      `INSERT INTO scaling_readiness_settings (connection_id, alert_enabled, alert_threshold, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (connection_id) DO UPDATE SET
         alert_enabled = EXCLUDED.alert_enabled,
         alert_threshold = EXCLUDED.alert_threshold,
         updated_at = EXCLUDED.updated_at`,
      [settings.connectionId, settings.alertEnabled, settings.alertThreshold, settings.updatedAt],
    );
    return settings;
  }

  async saveClusterNodeLoadSamples(samples: ClusterNodeLoadSample[]): Promise<void> {
    if (!this.pool) throw new Error('Database not initialized');
    const columns = LOAD_SAMPLE_COLUMNS.length;
    for (let start = 0; start < samples.length; start += LOAD_SAMPLE_INSERT_BATCH) {
      const batch = samples.slice(start, start + LOAD_SAMPLE_INSERT_BATCH);
      const placeholders = batch.map(
        (_, row) =>
          `(${LOAD_SAMPLE_COLUMNS.map((__, column) => `$${row * columns + column + 1}`).join(', ')}, ${LOAD_SAMPLE_STORED_AT.postgres}, ${LOAD_SAMPLE_COMMIT_XID.postgres})`,
      );
      await this.pool.query(
        `WITH inserted AS (
           INSERT INTO cluster_node_load_samples (${LOAD_SAMPLE_COLUMNS.join(', ')}, stored_at, commit_xid)
           VALUES ${placeholders.join(', ')}
           ON CONFLICT DO NOTHING
           RETURNING cluster_id, timestamp, commit_xid
         )
         INSERT INTO cluster_node_load_commits (cluster_id, commit_key, timestamp)
         SELECT DISTINCT cluster_id, commit_xid, timestamp FROM inserted
         ON CONFLICT DO NOTHING`,
        batch.flatMap(loadSampleParams),
      );
    }
  }

  async getClusterNodeLoadSamples(
    query: ClusterNodeLoadSampleQuery,
  ): Promise<ClusterNodeLoadSample[]> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      `SELECT * FROM (
         SELECT * FROM cluster_node_load_samples
         WHERE cluster_id = $1 AND timestamp >= $2 AND timestamp <= $3
         ORDER BY timestamp DESC, node_id ASC LIMIT $4
       ) AS recent ORDER BY timestamp ASC, node_id ASC`,
      [query.clusterId, query.from, query.to, query.limit ?? 200_000],
    );
    return result.rows.map(loadSampleFromRow);
  }

  async clusterNodeLoadWatermark(
    query: ClusterNodeLoadSampleQuery & { storedAfter: number },
  ): Promise<{ latestStoredAt: number; earliestTimestamp: number | null }> {
    if (!this.pool) throw new Error('Database not initialized');
    // The cursor is the oldest transaction still in progress, not the newest insert
    // clock. A row that commits later has an id at or beyond that cursor even when its
    // clock is older, so the next read still finds its hour. The read uses the commit
    // marker written with the sample. Stamping a legacy row also writes a marker so
    // other monitors can refresh that hour. Sequential scans are turned off so those lookups
    // stay on their indexes.
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(LOAD_SAMPLE_WATERMARK_POSTGRES_SETUP);
      const result = await client.query(LOAD_SAMPLE_WATERMARK_POSTGRES, [
        query.clusterId,
        query.from,
        query.to,
        query.storedAfter,
      ]);
      await client.query('COMMIT');
      const row = result.rows[0] ?? {};
      return {
        latestStoredAt: row.latest === null || row.latest === undefined ? 0 : Number(row.latest),
        earliestTimestamp:
          row.earliest === null || row.earliest === undefined ? null : Number(row.earliest),
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async getClusterLoadTotals(query: ClusterNodeLoadSampleQuery): Promise<ClusterLoadTotal[]> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      `SELECT timestamp, COUNT(*) AS rows_read, MAX(primary_count) AS primary_count,
              SUM(used_memory) AS used_memory, SUM(maxmemory) AS maxmemory
       FROM cluster_node_load_samples
       WHERE cluster_id = $1 AND timestamp >= $2 AND timestamp <= $3
       GROUP BY timestamp
       HAVING MIN(used_memory) >= 0
          AND SUM(CASE WHEN used_memory = 0 AND (used_memory_known IS NULL OR used_memory_known <> 1) THEN 1 ELSE 0 END) = 0
       ORDER BY timestamp ASC`,
      [query.clusterId, query.from, query.to],
    );
    return result.rows.map((row) => ({
      timestamp: Number(row.timestamp),
      rows: Number(row.rows_read),
      primaryCount: Number(row.primary_count),
      usedMemory: Number(row.used_memory),
      maxmemory: Number(row.maxmemory),
    }));
  }

  async pruneOldClusterNodeLoadSamples(cutoffTimestamp: number, clusterId?: string): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');
    const where = clusterId ? 'timestamp < $1 AND cluster_id = $2' : 'timestamp < $1';
    const params = clusterId ? [cutoffTimestamp, clusterId] : [cutoffTimestamp];
    const removed = await chunkedPostgresDelete(
      this.pool,
      'cluster_node_load_samples',
      where,
      params,
    );
    await chunkedPostgresDelete(this.pool, 'cluster_node_load_commits', where, params);
    return removed;
  }

  async getScaleEvaluation(clusterId: string): Promise<ScaleEvaluation | null> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      'SELECT evaluation FROM scale_evaluations WHERE cluster_id = $1',
      [clusterId],
    );
    return result.rows.length > 0 ? evaluationFromColumn(result.rows[0].evaluation) : null;
  }

  async saveScaleEvaluation(evaluation: ScaleEvaluation): Promise<void> {
    if (!this.pool) throw new Error('Database not initialized');
    await this.pool.query(
      `INSERT INTO scale_evaluations (cluster_id, evaluated_at, evaluation)
       VALUES ($1, $2, $3)
       ON CONFLICT (cluster_id) DO UPDATE SET
         evaluated_at = EXCLUDED.evaluated_at,
         evaluation = EXCLUDED.evaluation`,
      [evaluation.clusterId, evaluation.evaluatedAt, JSON.stringify(evaluation)],
    );
  }

  async getScaleRecommendationSettings(
    clusterId: string,
  ): Promise<StoredScaleRecommendationSettings | null> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      'SELECT * FROM scale_recommendation_settings WHERE cluster_id = $1',
      [clusterId],
    );
    if (result.rows.length === 0) return null;
    const row = result.rows[0];
    return {
      clusterId: row.cluster_id,
      settings: storedScaleRecommendationSettings(JSON.parse(row.settings)),
      updatedAt: Number(row.updated_at),
    };
  }

  async saveScaleRecommendationSettings(
    stored: StoredScaleRecommendationSettings,
  ): Promise<StoredScaleRecommendationSettings> {
    if (!this.pool) throw new Error('Database not initialized');
    await this.inTransaction(async (client) => {
      await this.lockScaleRecommendations(client, [stored.clusterId]);
      await client.query(
        `INSERT INTO scale_recommendation_settings (cluster_id, settings, updated_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (cluster_id) DO UPDATE SET
           settings = EXCLUDED.settings,
           updated_at = EXCLUDED.updated_at`,
        [stored.clusterId, JSON.stringify(stored.settings), stored.updatedAt],
      );
    });
    return stored;
  }

  // Serializes the scale-recommendation writes of one cluster. Two monitors can otherwise
  // both see no scale-out row and both insert a scale-in row.
  private async lockScaleRecommendations(client: PoolClient, clusterIds: readonly string[]): Promise<void> {
    for (const clusterId of [...new Set(clusterIds)].sort()) {
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext('betterdb.scale-recommendation:' || current_schema() || ':' || $1)::bigint)`,
        [clusterId],
      );
    }
  }

  async createScaleRecommendation(record: ScaleRecommendation): Promise<ScaleRecommendation | null> {
    if (!this.pool) throw new Error('Database not initialized');
    const active = record.status === 'open' || record.actedOn?.verdict === 'pending';
    try {
      const inserted = await this.inTransaction(async (client) => {
        await this.lockScaleRecommendations(client, [record.clusterId]);
        if (active && record.direction === 'in') {
          const blocking = await client.query(
            `SELECT 1 FROM scale_recommendations
             WHERE cluster_id = $1 AND direction = 'out'
               AND (status = 'open' OR pending_verdict = 1)
             LIMIT 1`,
            [record.clusterId],
          );
          if ((blocking.rowCount ?? 0) > 0) return false;
        }
        await client.query(
          `INSERT INTO scale_recommendations (${RECOMMENDATION_COLUMNS.join(', ')})
           VALUES (${RECOMMENDATION_COLUMNS.map((_, index) => `$${index + 1}`).join(', ')})`,
          recommendationParams(record),
        );
        return true;
      });
      return inserted ? record : null;
    } catch (error) {
      if (scaleRecommendationTaken(error)) return null;
      throw error;
    }
  }

  async applyScaleRecommendationWrites(
    write: Parameters<StoragePort['applyScaleRecommendationWrites']>[0],
  ): Promise<{ applied: boolean; cleared: ScaleRecommendation[] }> {
    if (!this.pool) throw new Error('Database not initialized');
    const activeOf = (record: ScaleRecommendation) =>
      record.status === 'open' || record.actedOn?.verdict === 'pending';
    try {
      return await this.inTransaction(async (client) => {
        const expected = write.expectedSettings;
        const clusterIds = [...write.creates, ...write.updates].map((record) => record.clusterId);
        if (expected) clusterIds.push(expected.clusterId);
        await this.lockScaleRecommendations(client, clusterIds);
        if (expected) {
          const stored = await client.query(
            'SELECT settings FROM scale_recommendation_settings WHERE cluster_id = $1',
            [expected.clusterId],
          );
          const row = stored.rows[0];
          const settings = row ? storedScaleRecommendationSettings(JSON.parse(row.settings)) : null;
          if (!matchesScaleRecommendationSettings(settings, expected)) throw scaleWriteConflict();
        }
        for (const record of write.creates) {
          if (activeOf(record)) {
            const same = await client.query(
              `SELECT 1 FROM scale_recommendations
               WHERE cluster_id = $1 AND direction = $2
                 AND (status = 'open' OR pending_verdict = 1)
               LIMIT 1`,
              [record.clusterId, record.direction],
            );
            if ((same.rowCount ?? 0) > 0) throw scaleWriteConflict();
          }
          const outInBatch = write.creates.some(
            (each) =>
              each.clusterId === record.clusterId && each.direction === 'out' && activeOf(each),
          );
          if (record.direction === 'in' && activeOf(record) && outInBatch) throw scaleWriteConflict();
          if (record.direction === 'in' && activeOf(record)) {
            const blocking = await client.query(
              `SELECT 1 FROM scale_recommendations
               WHERE cluster_id = $1 AND direction = 'out'
                 AND (status = 'open' OR pending_verdict = 1)
               LIMIT 1`,
              [record.clusterId],
            );
            if ((blocking.rowCount ?? 0) > 0) throw scaleWriteConflict();
          }
          if (record.direction === 'in' && activeOf(record)) {
            const latest = await client.query(
              `SELECT * FROM scale_recommendations
               WHERE cluster_id = $1 AND direction = 'in'
               ORDER BY opened_at DESC, id DESC
               LIMIT 1`,
              [record.clusterId],
            );
            const stored = latest.rows[0] ? recommendationFromRow(latest.rows[0]) : null;
            if (scaleInCreateCooling(stored, record.openedAt)) throw scaleWriteConflict();
          }
          await client.query(
            `INSERT INTO scale_recommendations (${RECOMMENDATION_COLUMNS.join(', ')})
             VALUES (${RECOMMENDATION_COLUMNS.map((_, index) => `$${index + 1}`).join(', ')})`,
            recommendationParams(record),
          );
        }
        for (const record of write.updates) {
          const update = recommendationUpdate(record);
          const result = await client.query(
            `UPDATE scale_recommendations
             SET ${update.columns.map((column, index) => `${column} = $${index + 1}`).join(', ')}
             WHERE id = $${update.columns.length + 1} AND revision = $${update.columns.length + 2}`,
            [...update.params, update.id, update.expectedRevision],
          );
          if ((result.rowCount ?? 0) === 0) throw scaleWriteConflict();
        }
        const cleared: ScaleRecommendation[] = [];
        for (const created of write.creates) {
          if (created.direction !== 'out' || !activeOf(created)) continue;
          const openIn = await client.query(
            `SELECT * FROM scale_recommendations
             WHERE cluster_id = $1 AND direction = 'in' AND status = 'open'`,
            [created.clusterId],
          );
          for (const row of openIn.rows) {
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
            const result = await client.query(
              `UPDATE scale_recommendations
               SET ${update.columns.map((column, index) => `${column} = $${index + 1}`).join(', ')}
               WHERE id = $${update.columns.length + 1} AND revision = $${update.columns.length + 2}`,
              [...update.params, update.id, update.expectedRevision],
            );
            if ((result.rowCount ?? 0) === 0) throw scaleWriteConflict();
            cleared.push({ ...next, revision: record.revision + 1 });
          }
        }
        return { applied: true, cleared };
      });
    } catch (error) {
      if (scaleRecommendationTaken(error)) return { applied: false, cleared: [] };
      throw error;
    }
  }

  async updateScaleRecommendation(record: ScaleRecommendation): Promise<boolean> {
    if (!this.pool) throw new Error('Database not initialized');
    const update = recommendationUpdate(record);
    const result = await this.pool.query(
      `UPDATE scale_recommendations
       SET ${update.columns.map((column, index) => `${column} = $${index + 1}`).join(', ')}
       WHERE id = $${update.columns.length + 1} AND revision = $${update.columns.length + 2}`,
      [...update.params, update.id, update.expectedRevision],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async getScaleRecommendation(id: string): Promise<ScaleRecommendation | null> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query('SELECT * FROM scale_recommendations WHERE id = $1', [id]);
    return result.rows.length > 0 ? recommendationFromRow(result.rows[0]) : null;
  }

  async listScaleRecommendations(query: ScaleRecommendationQuery): Promise<ScaleRecommendation[]> {
    if (!this.pool) throw new Error('Database not initialized');
    const where = ['cluster_id = $1'];
    const params: unknown[] = [query.clusterId];
    if (query.directions?.length) {
      params.push(query.directions);
      where.push(`direction = ANY($${params.length})`);
    }
    if (query.statuses?.length) {
      params.push(query.statuses);
      where.push(`status = ANY($${params.length})`);
    }
    if (query.actedOnFrom !== undefined) {
      params.push(query.actedOnFrom);
      where.push(`acted_on_at >= $${params.length}`);
    }
    if (query.actedOnTo !== undefined) {
      params.push(query.actedOnTo);
      where.push(`acted_on_at <= $${params.length}`);
    }
    params.push(query.limit ?? 100);
    const result = await this.pool.query(
      `SELECT * FROM scale_recommendations WHERE ${where.join(' AND ')}
       ORDER BY opened_at DESC, id DESC LIMIT $${params.length}`,
      params,
    );
    return result.rows.map(recommendationFromRow);
  }

  async pruneOldScaleRecommendations(cutoffTimestamp: number): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');
    return chunkedPostgresDelete(
      this.pool,
      'scale_recommendations',
      `${PRUNABLE_RECOMMENDATION} $1`,
      [cutoffTimestamp],
    );
  }

  async getPlacementPolicy(connectionId: string): Promise<PlacementPolicy | null> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      'SELECT connection_id, mode, policy, version, updated_at, paused_at, auto_opt_in, auto_drop FROM placement_policies WHERE connection_id = $1',
      [connectionId],
    );
    const row = result.rows[0];
    return row ? this.placementPolicyFromRow(row) : null;
  }

  async listPlacementPolicies(): Promise<PlacementPolicy[]> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      'SELECT connection_id, mode, policy, version, updated_at, paused_at, auto_opt_in, auto_drop FROM placement_policies ORDER BY connection_id',
    );
    return result.rows.map((row) => this.placementPolicyFromRow(row));
  }

  private placementPolicyFromRow(row: Record<string, any>): PlacementPolicy {
    const { settings, invalid } = readStoredPlacementSettings(row.policy);
    const optIn = readStoredAutoOptIn(row.auto_opt_in);
    return {
      connectionId: row.connection_id,
      mode: readStoredPlacementMode(row.mode, optIn),
      settings,
      version: Number(row.version),
      updatedAt: Number(row.updated_at),
      ...(invalid ? { invalid } : {}),
      ...(row.paused_at === null || row.paused_at === undefined
        ? {}
        : { pausedAt: Number(row.paused_at) }),
      ...placementAutoFieldsOf(optIn, readStoredAutoDrop(row.auto_drop)),
    };
  }

  async savePlacementMode(write: PlacementModeWrite): Promise<PlacementModeSaved | null> {
    return this.inTransaction(async (client) => {
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext('betterdb.placement-mode:' || current_schema() || ':' || $1))`,
        [write.connectionId],
      );
      const replaced = await client.query(
        `SELECT connection_id, mode, policy, version, updated_at, paused_at, auto_opt_in, auto_drop
         FROM placement_policies WHERE connection_id = $1 FOR UPDATE`,
        [write.connectionId],
      );
      const optInVersion = write.autoOptIn ? write.autoOptIn.policyVersion : null;
      if (optInVersion !== null && Number(replaced.rows[0]?.version ?? 0) !== optInVersion) {
        return null;
      }
      const result = await client.query(
        `INSERT INTO placement_policies (connection_id, mode, updated_at, auto_opt_in)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (connection_id) DO UPDATE SET
           mode = EXCLUDED.mode,
           updated_at = EXCLUDED.updated_at,
           auto_opt_in = CASE WHEN $5 THEN EXCLUDED.auto_opt_in ELSE placement_policies.auto_opt_in END,
           auto_drop = CASE WHEN $5 THEN NULL ELSE placement_policies.auto_drop END
         WHERE $6::integer IS NULL OR placement_policies.version = $6::integer
         RETURNING connection_id, mode, policy, version, updated_at, paused_at, auto_opt_in, auto_drop`,
        [
          write.connectionId,
          write.mode,
          write.updatedAt,
          write.autoOptIn ? JSON.stringify(write.autoOptIn) : null,
          write.autoOptIn !== undefined,
          optInVersion,
        ],
      );
      if (result.rows.length === 0) return null;
      return {
        policy: this.placementPolicyFromRow(result.rows[0]),
        replacedMode: replaced.rows[0] ? this.placementPolicyFromRow(replaced.rows[0]).mode : null,
      };
    });
  }

  async savePlacementSettings(
    write: PlacementSettingsWrite,
    expectedVersion: number,
  ): Promise<PlacementPolicy | null> {
    if (!this.pool) throw new Error('Database not initialized');
    if (write.autoOptInAt === undefined) {
      return this.writePlacementSettings(this.pool, write, expectedVersion);
    }
    return this.inTransaction(async (client) => {
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext('betterdb.placement-mode:' || current_schema() || ':' || $1))`,
        [write.connectionId],
      );
      const stored = await client.query(
        `SELECT connection_id, mode, policy, version, updated_at, paused_at, auto_opt_in, auto_drop
         FROM placement_policies WHERE connection_id = $1 FOR UPDATE`,
        [write.connectionId],
      );
      const at = stored.rows[0]
        ? (this.placementPolicyFromRow(stored.rows[0]).autoOptIn?.at ?? null)
        : null;
      if (at !== write.autoOptInAt) return null;
      return this.writePlacementSettings(client, write, expectedVersion);
    });
  }

  private async writePlacementSettings(
    db: Pool | PoolClient,
    write: PlacementSettingsWrite,
    expectedVersion: number,
  ): Promise<PlacementPolicy | null> {
    const policy = JSON.stringify(write.settings);
    const result =
      expectedVersion === 0
        ? await db.query(
            `INSERT INTO placement_policies (connection_id, mode, policy, version, updated_at)
             VALUES ($1, $2, $3, 1, $4)
             ON CONFLICT (connection_id) DO UPDATE SET
               policy = EXCLUDED.policy,
               version = 1,
               updated_at = EXCLUDED.updated_at
             WHERE placement_policies.version = 0
             RETURNING connection_id, mode, policy, version, updated_at, paused_at, auto_opt_in, auto_drop`,
            [write.connectionId, write.modeIfNew, policy, write.updatedAt],
          )
        : await db.query(
            `UPDATE placement_policies SET policy = $1, version = version + 1, updated_at = $2
             WHERE connection_id = $3 AND version = $4
             RETURNING connection_id, mode, policy, version, updated_at, paused_at, auto_opt_in, auto_drop`,
            [policy, write.updatedAt, write.connectionId, expectedVersion],
          );
    const row = result.rows[0];
    return row ? this.placementPolicyFromRow(row) : null;
  }

  async savePlacementPause(write: PlacementPauseWrite): Promise<PlacementPauseSaved> {
    return this.inTransaction(async (client) => {
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext('betterdb.placement-mode:' || current_schema() || ':' || $1))`,
        [write.connectionId],
      );
      const replaced = await client.query(
        `SELECT paused_at FROM placement_policies WHERE connection_id = $1 FOR UPDATE`,
        [write.connectionId],
      );
      const result = await client.query(
        `INSERT INTO placement_policies (connection_id, mode, updated_at, paused_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (connection_id) DO UPDATE SET
           paused_at = CASE WHEN EXCLUDED.paused_at IS NULL THEN NULL
                            ELSE COALESCE(placement_policies.paused_at, EXCLUDED.paused_at) END,
           updated_at = EXCLUDED.updated_at
         RETURNING connection_id, mode, policy, version, updated_at, paused_at, auto_opt_in, auto_drop`,
        [write.connectionId, write.modeIfNew, write.updatedAt, write.pausedAt],
      );
      const before = replaced.rows[0]?.paused_at;
      return {
        policy: this.placementPolicyFromRow(result.rows[0]),
        replacedPausedAt: before === null || before === undefined ? null : Number(before),
      };
    });
  }

  async pausePlacementAuto(write: PlacementAutoPauseWrite): Promise<PlacementPolicy | null> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      `UPDATE placement_policies
       SET paused_at = $1, updated_at = $2
       WHERE connection_id = $3 AND mode = 'auto' AND paused_at IS NULL
       RETURNING connection_id, mode, policy, version, updated_at, paused_at, auto_opt_in, auto_drop`,
      [write.pausedAt, write.updatedAt, write.connectionId],
    );
    const row = result.rows[0];
    return row ? this.placementPolicyFromRow(row) : null;
  }

  async dropPlacementAuto(write: PlacementAutoDropWrite): Promise<PlacementPolicy | null> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      `UPDATE placement_policies
       SET mode = 'approve', auto_opt_in = NULL, auto_drop = $1, updated_at = $2
       WHERE connection_id = $3 AND mode = 'auto' AND auto_opt_in::jsonb->>'at' = $4::text
         AND ($5::integer IS NULL OR version = $5::integer)
       RETURNING connection_id, mode, policy, version, updated_at, paused_at, auto_opt_in, auto_drop`,
      [
        JSON.stringify(write.drop),
        write.updatedAt,
        write.connectionId,
        String(write.optInAt),
        write.version ?? null,
      ],
    );
    const row = result.rows[0];
    return row ? this.placementPolicyFromRow(row) : null;
  }

  async createPlacementAction(
    action: PlacementAction,
    steps: PlacementStep[],
  ): Promise<PlacementAction> {
    assertPlacementSteps(action, steps);
    const stored = placementActionToCreate(action, Date.now());
    return this.inTransaction(async (client) => {
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext('betterdb.placement-auto:' || current_schema() || ':' || $1))`,
        [action.connectionId],
      );
      return insertPlacementAction(client, stored, steps);
    });
  }

  async createPlacementActionIfNoneOpen(
    action: PlacementAction,
    steps: PlacementStep[],
    options: PlacementCreateOptions = {},
  ): Promise<PlacementAction | null> {
    assertPlacementSteps(action, steps);
    const stored = placementActionToCreate(action, Date.now());
    const alone = options.aloneOnConnection === true;
    return this.inTransaction(async (client) => {
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext('betterdb.placement-auto:' || current_schema() || ':' || $1))`,
        [action.connectionId],
      );
      const taken = await client.query(
        `SELECT 1 FROM placement_actions
         WHERE connection_id = $1 AND state = ANY($3)
           AND (source_shard_id = $2
             OR ($4 AND state <> 'proposed'))
         LIMIT 1`,
        [action.connectionId, action.sourceShardId, [...PLACEMENT_OPEN_STATES], alone],
      );
      return taken.rowCount === 0 ? insertPlacementAction(client, stored, steps) : null;
    });
  }

  async createPlacementRollback(
    rollback: PlacementAction,
    steps: PlacementStep[],
    link: PlacementRollbackLink,
  ): Promise<{ rollback: PlacementAction; original: PlacementAction } | null> {
    const originalId = rollback.rollbackOf;
    if (originalId === null) {
      throw new Error(`Placement rollback ${rollback.id} rolls back no action`);
    }
    assertPlacementSteps(rollback, steps);
    if (link.from.length === 0) return null;
    const stored = placementActionToCreate(rollback, Date.now());
    return this.inTransaction(async (client) => {
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext('betterdb.placement-auto:' || current_schema() || ':' || $1))`,
        [rollback.connectionId],
      );
      const linked = await client.query(
        `UPDATE placement_actions SET rolled_back_by = $1
         WHERE id = $2 AND state = ANY($3::text[])
           AND rolled_back_by IS NOT DISTINCT FROM $4
         RETURNING *`,
        [rollback.id, originalId, [...link.from], link.rolledBackBy],
      );
      if (linked.rowCount === 0) return null;
      return {
        rollback: await insertPlacementAction(client, stored, steps),
        original: placementFromRow<PlacementAction>(PLACEMENT_ACTION_COLUMNS, linked.rows[0]),
      };
    });
  }

  async getPlacementAction(
    id: string,
  ): Promise<{ action: PlacementAction; steps: PlacementStep[] } | null> {
    return this.inTransaction(async (client) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const action = await client.query('SELECT * FROM placement_actions WHERE id = $1', [id]);
      if (action.rowCount === 0) return null;
      const steps = await client.query(
        'SELECT * FROM placement_steps WHERE action_id = $1 ORDER BY step_index ASC',
        [id],
      );
      return {
        action: placementFromRow<PlacementAction>(PLACEMENT_ACTION_COLUMNS, action.rows[0]),
        steps: steps.rows.map((row) =>
          placementFromRow<PlacementStep>(PLACEMENT_STEP_COLUMNS, row),
        ),
      };
    });
  }

  async listPlacementActions(
    connectionId: string,
    params: PlacementActionListParams,
  ): Promise<PlacementActionPage> {
    if (!this.pool) throw new Error('Database not initialized');
    const limit = placementPageLimit(params.limit);
    const args: unknown[] = [connectionId];
    const where = ['connection_id = $1'];
    const arg = (value: unknown) => {
      args.push(value);
      return `$${args.length}`;
    };
    if (params.states) {
      if (params.states.length === 0) return { items: [], nextCursor: null };
      where.push(`state = ANY(${arg(params.states)}::text[])`);
    }
    if (params.startedOnly) where.push('started_at IS NOT NULL');
    if (params.verifiedFrom !== undefined) {
      where.push(`verified_at >= ${arg(params.verifiedFrom)}`);
    }
    if (params.endedFrom !== undefined) where.push(`ended_at >= ${arg(params.endedFrom)}`);
    if (params.openOrEndedFrom !== undefined) {
      where.push(`(ended_at IS NULL OR ended_at >= ${arg(params.openOrEndedFrom)})`);
    }
    if (params.from !== undefined) where.push(`created_at >= ${arg(params.from)}`);
    if (params.to !== undefined) where.push(`created_at <= ${arg(params.to)}`);
    if (params.cursor) {
      const after = parsePlacementCursor(params.cursor);
      const createdAt = arg(after.createdAt);
      where.push(
        `(created_at < ${createdAt} OR (created_at = ${createdAt} AND id < ${arg(after.id)}))`,
      );
    }
    const result = await this.pool.query(
      `SELECT * FROM placement_actions WHERE ${where.join(' AND ')}
       ORDER BY created_at DESC, id DESC LIMIT ${arg(limit + 1)}`,
      args,
    );
    const items = result.rows
      .slice(0, limit)
      .map((row) => placementFromRow(PLACEMENT_ACTION_COLUMNS, row));
    return {
      items,
      nextCursor: result.rows.length > limit ? placementCursor(items[items.length - 1]) : null,
    };
  }

  async listOpenPlacementActions(): Promise<PlacementAction[]> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      `SELECT * FROM placement_actions WHERE NOT (state = ANY($1::text[])) ORDER BY created_at ASC`,
      [PLACEMENT_TERMINAL_STATES],
    );
    return result.rows.map((row) => placementFromRow(PLACEMENT_ACTION_COLUMNS, row));
  }

  async transitionPlacementAction(
    id: string,
    from: readonly PlacementActionState[],
    patch: PlacementActionPatch,
    expect: PlacementActionExpect = {},
  ): Promise<PlacementAction | null> {
    assertPlacementMove(id, from, patch.state);
    if (from.length === 0) return null;
    const set = placementPatchColumns(patch, Date.now());
    const params = [...set.params];
    const assignments = set.columns.map((column, index) => `${column} = $${index + 1}`);
    if (set.endStamp !== null) {
      params.push(set.endStamp);
      assignments.push(`ended_at = COALESCE(ended_at, $${params.length})`);
    }
    const where = [`id = $${params.length + 1}`, `state = ANY($${params.length + 2}::text[])`];
    const whereParams: unknown[] = [id, from];
    for (const [column, length] of [
      ['gate_decisions', expect.gateDecisions],
      ['anomaly_event_ids', expect.anomalyEventIds],
    ] as const) {
      if (length === undefined) continue;
      whereParams.push(length);
      where.push(`json_array_length(${column}::json) = $${params.length + whereParams.length}`);
    }
    if (expect.rolledBackBy !== undefined) {
      whereParams.push(expect.rolledBackBy);
      where.push(`rolled_back_by IS NOT DISTINCT FROM $${params.length + whereParams.length}`);
    }
    const stepStates = expect.stepStates;
    if (stepStates !== undefined) {
      whereParams.push(stepStates.length);
      where.push(
        `(SELECT COUNT(*) FROM placement_steps s WHERE s.action_id = placement_actions.id) = $${params.length + whereParams.length}`,
      );
      whereParams.push([...stepStates]);
      where.push(
        `NOT EXISTS (SELECT 1 FROM placement_steps s WHERE s.action_id = placement_actions.id
          AND s.step_index::text || ':' || s.state <> ALL($${params.length + whereParams.length}::text[]))`,
      );
    }
    const approving = patch.state === 'approved';
    if (approving) {
      whereParams.push(PLACEMENT_OPEN_STATES.filter((state) => state !== 'proposed'));
      where.push(
        `NOT EXISTS (SELECT 1 FROM placement_actions other
          WHERE other.connection_id = placement_actions.connection_id
            AND other.id <> placement_actions.id AND other.mode_at_creation = 'auto'
            AND other.state = ANY($${params.length + whereParams.length}::text[]))`,
      );
    }
    try {
      return await this.inTransaction(async (client) => {
        if (approving) {
          await client.query(
            `SELECT pg_advisory_xact_lock(hashtext('betterdb.placement-auto:' || current_schema() || ':' || connection_id))
             FROM placement_actions WHERE id = $1`,
            [id],
          );
        }
        if (stepStates !== undefined) {
          // A step written meanwhile waits, so the steps checked below are the ones
          // this write commits with.
          await client.query(
            'SELECT 1 FROM placement_steps WHERE action_id = $1 ORDER BY step_index FOR UPDATE',
            [id],
          );
        }
        const result = await client.query(
          `UPDATE placement_actions SET ${assignments.join(', ')}
           WHERE ${where.join(' AND ')}
           RETURNING *`,
          [...params, ...whereParams],
        );
        if (result.rowCount === 0) return null;
        const action = placementFromRow<PlacementAction>(PLACEMENT_ACTION_COLUMNS, result.rows[0]);
        if (action.state === 'running') {
          const nodeIds = placementNodesToLock(action);
          const rolledBack =
            action.kind !== 'rollback' || action.rollbackOf === null
              ? null
              : await client.query('SELECT state FROM placement_actions WHERE id = $1 FOR UPDATE', [
                  action.rollbackOf,
                ]);
          const handedFrom =
            rolledBack?.rows[0]?.state === 'rolling_back' ? action.rollbackOf : null;
          await client.query(
            `INSERT INTO placement_locks (node_id, action_id, acquired_at)
             SELECT node_id, $2, $3 FROM UNNEST($1::text[]) AS node_id ORDER BY node_id
             ON CONFLICT (node_id) DO UPDATE SET action_id = EXCLUDED.action_id
             WHERE placement_locks.action_id = $4::text`,
            [nodeIds, id, action.startedAt ?? Date.now(), handedFrom],
          );
          const taken = await client.query(
            'SELECT 1 FROM placement_locks WHERE node_id = ANY($1::text[]) AND action_id <> $2 LIMIT 1',
            [nodeIds, id],
          );
          if ((taken.rowCount ?? 0) > 0) throw new PlacementLockTaken();
        }
        if (PLACEMENT_TERMINAL_STATES.includes(action.state)) {
          const original =
            action.kind !== 'rollback' || action.rollbackOf === null
              ? null
              : await client.query('SELECT * FROM placement_actions WHERE id = $1 FOR UPDATE', [
                  action.rollbackOf,
                ]);
          if (original && holdsPlacementLocks(original.rows[0]?.state)) {
            const { clusterNodes } = placementFromRow<PlacementAction>(
              PLACEMENT_ACTION_COLUMNS,
              original.rows[0],
            );
            await client.query(
              'SELECT node_id FROM placement_locks WHERE action_id = $1 ORDER BY node_id FOR UPDATE',
              [id],
            );
            await client.query(
              `UPDATE placement_locks SET action_id = $2
               WHERE node_id IN (
                 SELECT node_id FROM placement_locks
                 WHERE action_id = $1 AND node_id = ANY($3::text[])
                 ORDER BY node_id FOR UPDATE
               )`,
              [id, action.rollbackOf, clusterNodes],
            );
          }
          await client.query(
            `DELETE FROM placement_locks
             WHERE node_id IN (
               SELECT node_id FROM placement_locks WHERE action_id = $1 ORDER BY node_id FOR UPDATE
             )`,
            [id],
          );
        }
        return action;
      });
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
    if (!this.pool) throw new Error('Database not initialized');
    if (from && from.length === 0) return null;
    const set = placementColumns<PlacementStep>(PLACEMENT_STEP_COLUMNS, patch, [
      'actionId',
      'index',
      'sourceNodeId',
      'targetNodeId',
    ]);
    const args: unknown[] = [...set.params, actionId, index];
    const assignments = set.columns.length
      ? set.columns.map((column, position) => `${column} = $${position + 1}`).join(', ')
      : 'state = state';
    let stateCheck = '';
    if (from) {
      args.push(from);
      stateCheck = ` AND state = ANY($${args.length}::text[])`;
    }
    let claimCheck = '';
    if (claim) {
      args.push(claim.claimOrder, claim.sendingAt);
      claimCheck = ` AND claim_order IS NOT DISTINCT FROM $${args.length - 1}::bigint AND sending_at IS NOT DISTINCT FROM $${args.length}::bigint`;
    }
    const result = await this.pool.query(
      `UPDATE placement_steps SET ${assignments}
       WHERE action_id = $${set.params.length + 1} AND step_index = $${set.params.length + 2}${stateCheck}${claimCheck}
       RETURNING *`,
      args,
    );
    return result.rowCount === 0 ? null : placementFromRow(PLACEMENT_STEP_COLUMNS, result.rows[0]);
  }

  async claimPlacementStep(
    actionId: string,
    index: number,
    claim: PlacementStepClaim,
  ): Promise<PlacementStep | null> {
    return this.inTransaction(async (client) => {
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext('betterdb.placement-claim:' || current_schema()))`,
      );
      const result = await client.query(
        `UPDATE placement_steps
         SET state = 'sending', jobs_before = $1, sending_at = $2,
           claim_order = (SELECT COALESCE(MAX(claim_order), 0) + 1 FROM placement_steps)
         WHERE action_id = $3 AND step_index = $4 AND state = 'planned'
           AND (NOT $5::boolean OR NOT EXISTS (
             SELECT 1 FROM placement_policies p
             JOIN placement_actions a ON a.connection_id = p.connection_id
             WHERE a.id = placement_steps.action_id AND p.mode <> 'auto'))
         RETURNING *`,
        [
          claim.jobsBefore === null ? null : JSON.stringify(claim.jobsBefore),
          claim.sendingAt,
          actionId,
          index,
          claim.requireAuto === true,
        ],
      );
      return result.rowCount === 0
        ? null
        : placementFromRow(PLACEMENT_STEP_COLUMNS, result.rows[0]);
    });
  }

  async freeOrphanedPlacementLocks(): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      `DELETE FROM placement_locks WHERE action_id NOT IN (
         SELECT id FROM placement_actions WHERE NOT (state = ANY($1::text[]))
       ) AND action_id NOT LIKE 'act:%'`,
      [PLACEMENT_TERMINAL_STATES],
    );
    return result.rowCount ?? 0;
  }

  async placementStepsSince(connectionId: string, since: number): Promise<PlacementStepRead[]> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      `SELECT s.*, a.source_shard_id AS action_source_shard_id FROM placement_steps s
       JOIN placement_actions a ON a.id = s.action_id
       WHERE a.connection_id = $1 AND s.sending_at IS NOT NULL
         AND (s.sending_at >= $2 OR s.ended_at IS NULL OR s.ended_at >= $2)
       ORDER BY s.action_id, s.step_index`,
      [connectionId, since],
    );
    return result.rows.map((row) => placementStepReadOf(row));
  }

  async prunePlacementActions(before: number): Promise<number> {
    return this.inTransaction(async (client) => {
      const ended = await client.query(
        `DELETE FROM placement_actions
         WHERE state = ANY($1::text[]) AND ended_at IS NOT NULL AND ended_at < $2
         RETURNING id`,
        [PLACEMENT_TERMINAL_STATES, before],
      );
      if (ended.rowCount === 0) return 0;
      await client.query('DELETE FROM placement_steps WHERE action_id = ANY($1::text[])', [
        ended.rows.map((row) => row.id),
      ]);
      return ended.rowCount ?? 0;
    });
  }

  async getActionModes(connectionId: string): Promise<ActionModeRecord[]> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(ACTION_MODES_OF_CONNECTION('$1'), [connectionId]);
    return result.rows.map(actionModeFromRow);
  }

  async saveActionMode(
    connectionId: string,
    kind: string,
    mode: ActionMode,
    updatedAt: number,
    autoOptIn: ActionAutoOptIn | null = null,
  ): Promise<void> {
    if (!this.pool) throw new Error('Database not initialized');
    await this.pool.query(
      `INSERT INTO action_modes (connection_id, kind, mode, updated_at,
         auto_opt_in_at, auto_opt_in_user, auto_opt_in_email, auto_opt_in_host, auto_opt_in_port,
         auto_drop_reason, auto_drop_detail, auto_drop_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NULL, NULL, NULL)
       ON CONFLICT (connection_id, kind) DO UPDATE SET
         mode = EXCLUDED.mode,
         updated_at = EXCLUDED.updated_at,
         auto_opt_in_at = EXCLUDED.auto_opt_in_at,
         auto_opt_in_user = EXCLUDED.auto_opt_in_user,
         auto_opt_in_email = EXCLUDED.auto_opt_in_email,
         auto_opt_in_host = EXCLUDED.auto_opt_in_host,
         auto_opt_in_port = EXCLUDED.auto_opt_in_port,
         auto_drop_reason = NULL,
         auto_drop_detail = NULL,
         auto_drop_at = NULL`,
      [
        connectionId,
        kind,
        mode,
        updatedAt,
        autoOptIn?.at ?? null,
        autoOptIn?.userId ?? null,
        autoOptIn?.email ?? null,
        autoOptIn?.host ?? null,
        autoOptIn?.port ?? null,
      ],
    );
  }

  async dropActionAuto(
    connectionId: string,
    kind: string,
    optInAt: number,
    drop: ActionAutoDrop,
  ): Promise<boolean> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      `UPDATE action_modes SET mode = 'approve', updated_at = $1,
         auto_opt_in_at = NULL, auto_opt_in_user = NULL, auto_opt_in_email = NULL,
         auto_opt_in_host = NULL, auto_opt_in_port = NULL,
         auto_drop_reason = $2, auto_drop_detail = $3, auto_drop_at = $1
       WHERE connection_id = $4 AND kind = $5 AND mode = 'auto' AND auto_opt_in_at = $6`,
      [drop.at, drop.reason, drop.detail, connectionId, kind, optInAt],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async createActionIfNoneOpen(action: Action): Promise<Action | null> {
    assertNewAction(action);
    const values = actionColumns(action);
    try {
      return await this.inTransaction(async (client) => {
        await client.query(
          `SELECT pg_advisory_xact_lock(hashtext('betterdb.action-proposal:' || current_schema() || ':' || $1 || ':' || $2 || ':' || $3))`,
          [action.connectionId, action.kind, action.findingKey],
        );
        const taken = await client.query(
          `SELECT 1 FROM actions
           WHERE connection_id = $1 AND kind = $2 AND finding_key = $3
             AND state IN ('proposed', 'approved', 'running')
           LIMIT 1`,
          [action.connectionId, action.kind, action.findingKey],
        );
        if ((taken.rowCount ?? 0) > 0) return null;
        const result = await client.query(
          `INSERT INTO actions (${values.columns.join(', ')})
           VALUES (${values.columns.map((_, index) => `$${index + 1}`).join(', ')})
           RETURNING *`,
          values.params,
        );
        return actionFromRow(result.rows[0]);
      });
    } catch (error) {
      if (openActionTaken(error)) return null;
      throw error;
    }
  }

  async getAction(id: string): Promise<Action | null> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query('SELECT * FROM actions WHERE id = $1', [id]);
    return result.rowCount === 0 ? null : actionFromRow(result.rows[0]);
  }

  async listActions(connectionId: string | null, params: ActionListParams): Promise<ActionPage> {
    if (!this.pool) throw new Error('Database not initialized');
    const limit = actionPageLimit(params.limit);
    const args: unknown[] = [];
    const where: string[] = [];
    const arg = (value: unknown) => {
      args.push(value);
      return `$${args.length}`;
    };
    if (connectionId !== null) where.push(`connection_id = ${arg(connectionId)}`);
    for (const [column, values] of [
      ['state', params.states],
      ['kind', params.kinds],
    ] as const) {
      if (!values) continue;
      if (values.length === 0) return { items: [], nextCursor: null };
      where.push(`${column} = ANY(${arg(values)}::text[])`);
    }
    if (params.findingKey !== undefined) where.push(`finding_key = ${arg(params.findingKey)}`);
    if (params.createdFrom !== undefined) where.push(`created_at >= ${arg(params.createdFrom)}`);
    if (params.cursor) {
      const after = parseActionCursor(params.cursor);
      const createdAt = arg(after.createdAt);
      where.push(
        `(created_at < ${createdAt} OR (created_at = ${createdAt} AND id < ${arg(after.id)}))`,
      );
    }
    const result = await this.pool.query(
      `SELECT * FROM actions ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY created_at DESC, id DESC LIMIT ${arg(limit + 1)}`,
      args,
    );
    const page = result.rows.slice(0, limit);
    await this.endUnreadableActions(unreadableActionsToEnd(page, Date.now()));
    return {
      items: actionsFromRows(page),
      nextCursor: result.rows.length > limit ? actionRowCursor(page[page.length - 1]) : null,
    };
  }

  private async endUnreadableActions(entries: readonly UnreadableAction[]): Promise<void> {
    if (!this.pool || entries.length === 0) return;
    for (const entry of entries) {
      await this.inTransaction(async (client) => {
        // The row is read again under a lock: it may have ended or been rewritten since.
        const current = await client.query('SELECT * FROM actions WHERE id = $1 FOR UPDATE', [
          entry.id,
        ]);
        const row = current.rows[0] as Record<string, unknown> | undefined;
        if (!row || !isActionOpen(row.state as ActionState) || actionRowReadable(row)) return;
        await client.query(
          `UPDATE actions SET state = $1, ended_at = COALESCE(ended_at, $2), message = $3
           WHERE id = $4`,
          [entry.end, Date.now(), ACTION_UNREADABLE_MESSAGE, entry.id],
        );
        await client.query('DELETE FROM placement_locks WHERE action_id = $1', [entry.id]);
      });
    }
  }

  async listOpenActions(): Promise<Action[]> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      `SELECT * FROM actions WHERE state IN ('proposed', 'approved', 'running')
       ORDER BY created_at ASC, id ASC`,
    );
    await this.endUnreadableActions(unreadableActionsToEnd(result.rows, Date.now()));
    return actionsFromRows(result.rows);
  }

  async transitionAction(
    id: string,
    from: readonly ActionState[],
    patch: ActionPatch,
  ): Promise<Action | null> {
    assertActionMove(id, from, patch.state);
    if (from.length === 0) return null;
    const set = actionPatchColumns(patch, Date.now());
    const params = [...set.params];
    const assignments = set.columns.map((column, index) => `${column} = $${index + 1}`);
    if (set.endStamp !== null) {
      params.push(set.endStamp);
      assignments.push(`ended_at = COALESCE(ended_at, $${params.length})`);
    }
    try {
      return await this.inTransaction(async (client) => {
        const result = await client.query(
          `UPDATE actions SET ${assignments.join(', ')}
           WHERE id = $${params.length + 1} AND state = ANY($${params.length + 2}::text[])
           RETURNING *`,
          [...params, id, from],
        );
        if (result.rowCount === 0) return null;
        const action = actionFromRow(result.rows[0]);
        if (action.state === 'running') {
          const nodeIds = actionNodesToLock(action);
          await client.query(
            `INSERT INTO placement_locks (node_id, action_id, acquired_at)
             SELECT node_id, $2, $3 FROM UNNEST($1::text[]) AS node_id ORDER BY node_id
             ON CONFLICT (node_id) DO NOTHING`,
            [nodeIds, id, action.startedAt ?? Date.now()],
          );
          // Owning every lock is what counts: a holder that let go between the insert and
          // this read would otherwise look like no conflict, with the node left unlocked.
          const owned = await client.query(
            'SELECT COUNT(*)::int AS count FROM placement_locks WHERE node_id = ANY($1::text[]) AND action_id = $2',
            [nodeIds, id],
          );
          if (Number(owned.rows[0]?.count) !== nodeIds.length) throw new ActionLockTaken();
        }
        if (ACTION_TERMINAL_STATES.includes(action.state)) {
          await client.query(
            `DELETE FROM placement_locks
             WHERE node_id IN (
               SELECT node_id FROM placement_locks WHERE action_id = $1 ORDER BY node_id FOR UPDATE
             )`,
            [id],
          );
        }
        return action;
      });
    } catch (error) {
      if (lostActionStart(error, patch.state, from)) return null;
      throw error;
    }
  }

  async getNodeLockHolders(nodeIds: readonly string[]): Promise<Record<string, string>> {
    if (!this.pool) throw new Error('Database not initialized');
    if (nodeIds.length === 0) return {};
    const result = await this.pool.query(
      'SELECT node_id, action_id FROM placement_locks WHERE node_id = ANY($1::text[])',
      [[...nodeIds]],
    );
    return Object.fromEntries(result.rows.map((row) => [row.node_id, row.action_id]));
  }

  async freeOrphanedActionLocks(): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      `DELETE FROM placement_locks WHERE action_id LIKE $1 AND action_id NOT IN (
         SELECT id FROM actions WHERE state = 'running'
       )`,
      [ACTION_LOCK_PREFIX_PATTERN],
    );
    return result.rowCount ?? 0;
  }

  async pruneActions(before: number): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      `DELETE FROM actions
       WHERE state NOT IN ('proposed', 'approved', 'running')
         AND ended_at IS NOT NULL AND ended_at < $1`,
      [before],
    );
    return result.rowCount ?? 0;
  }

  async listActionIgnores(connectionId: string, kind?: string): Promise<ActionIgnore[]> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      `SELECT * FROM action_ignores WHERE connection_id = $1 AND ($2::text IS NULL OR kind = $2)
       ORDER BY created_at, ignore_key`,
      [connectionId, kind ?? null],
    );
    return result.rows.map(actionIgnoreFromRow);
  }

  async addActionIgnore(ignore: ActionIgnore): Promise<boolean> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      `INSERT INTO action_ignores (connection_id, kind, ignore_key, created_at, created_by)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (connection_id, kind, ignore_key) DO NOTHING`,
      [ignore.connectionId, ignore.kind, ignore.key, ignore.createdAt, ignore.createdBy],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async removeActionIgnore(connectionId: string, kind: string, key: string): Promise<boolean> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      'DELETE FROM action_ignores WHERE connection_id = $1 AND kind = $2 AND ignore_key = $3',
      [connectionId, kind, key],
    );
    return (result.rowCount ?? 0) > 0;
  }

  private kvCacheSnapshotFromRow(r: Record<string, any>): KvCacheFootprintSnapshot {
    const json = <T>(v: unknown): T => (typeof v === 'string' ? JSON.parse(v) : v) as T;
    const nullableNumber = (v: unknown): number | null =>
      v === null || v === undefined ? null : Number(v);
    return {
      connectionId: r.connection_id,
      timestamp: Number(r.timestamp),
      detected: r.detected,
      layout: r.layout,
      scannedKeys: Number(r.scanned_keys),
      matchedKeys: Number(r.matched_keys),
      sampledKeys: Number(r.sampled_keys),
      scanComplete: r.scan_complete,
      primariesScanned: Number(r.primaries_scanned),
      primariesTotal: nullableNumber(r.primaries_total),
      chunksEst: Number(r.chunks_est),
      bytesEst: nullableNumber(r.bytes_est),
      usedMemory: Number(r.used_memory),
      maxmemory: Number(r.maxmemory),
      maxmemoryPolicy: r.maxmemory_policy,
      lmcacheMemoryShare: nullableNumber(r.lmcache_memory_share),
      noTtlRatio: nullableNumber(r.no_ttl_ratio),
      orphanRatio: nullableNumber(r.orphan_ratio),
      evictedKeysDelta: nullableNumber(r.evicted_keys_delta),
      evictedKeysIntervalMs: nullableNumber(r.evicted_keys_interval_ms),
      otherDbs: json<number[]>(r.other_dbs),
      perModel: json<KvCacheModelFootprint[]>(r.per_model),
    };
  }

  private kvCacheSampleFromRow(r: Record<string, any>): KvCacheEngineSample {
    return {
      engineId: r.engine_id,
      connectionId: r.connection_id,
      modelName: r.model_name,
      timestamp: Number(r.timestamp),
      requestedTokens: Number(r.requested_tokens),
      hitTokens: Number(r.hit_tokens),
      lookupTokens: Number(r.lookup_tokens),
      lookupHits: Number(r.lookup_hits),
      remoteReadBytes: Number(r.remote_read_bytes),
      remoteWriteBytes: Number(r.remote_write_bytes),
      remoteReadRequests: Number(r.remote_read_requests),
      remoteWriteRequests: Number(r.remote_write_requests),
      remotePingErrors: Number(r.remote_ping_errors),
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
      scrapeAuthEncrypted: r.scrape_auth_encrypted,
      otlpEngineId: r.otlp_engine_id,
      enabled: r.enabled,
      createdAt: Number(r.created_at),
      lastSeenAt: r.last_seen_at === null ? null : Number(r.last_seen_at),
      lastError: r.last_error,
    };
  }

  async saveKvCacheFootprintSnapshot(s: KvCacheFootprintSnapshot): Promise<void> {
    if (!this.pool) throw new Error('Database not initialized');
    await this.pool.query(
      `INSERT INTO kv_cache_footprint_snapshots
        (connection_id, timestamp, detected, layout, scanned_keys, matched_keys, sampled_keys,
         scan_complete, primaries_scanned, primaries_total, chunks_est, bytes_est, used_memory, maxmemory,
         maxmemory_policy, lmcache_memory_share, no_ttl_ratio, orphan_ratio, evicted_keys_delta, evicted_keys_interval_ms,
         other_dbs, per_model)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)`,
      [
        s.connectionId,
        s.timestamp,
        s.detected,
        s.layout,
        s.scannedKeys,
        s.matchedKeys,
        s.sampledKeys,
        s.scanComplete,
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
      ],
    );
  }

  async getKvCacheFootprintSnapshots(
    query: KvCacheFootprintQuery,
  ): Promise<KvCacheFootprintSnapshot[]> {
    if (!this.pool) throw new Error('Database not initialized');
    const params = [
      query.connectionId,
      query.from ?? 0,
      query.to ?? Number.MAX_SAFE_INTEGER,
      query.limit ?? 2000,
    ];
    const result = query.bucketMs
      ? await this.pool.query(
          `SELECT * FROM (
             SELECT * FROM (
               SELECT *, ROW_NUMBER() OVER (
                 PARTITION BY (timestamp - $2::bigint) / $5::bigint ORDER BY timestamp DESC, id DESC
               ) AS bucket_rank
               FROM kv_cache_footprint_snapshots
               WHERE connection_id = $1 AND timestamp >= $2 AND timestamp <= $3
             ) AS ranked WHERE bucket_rank = 1
             ORDER BY timestamp DESC, id DESC LIMIT $4
           ) AS recent ORDER BY timestamp ASC, id ASC`,
          [...params, Math.ceil(query.bucketMs)],
        )
      : await this.pool.query(
          `SELECT * FROM (
             SELECT * FROM kv_cache_footprint_snapshots
             WHERE connection_id = $1 AND timestamp >= $2 AND timestamp <= $3
             ORDER BY timestamp DESC, id DESC LIMIT $4
           ) AS recent ORDER BY timestamp ASC, id ASC`,
          params,
        );
    return result.rows.map((r) => this.kvCacheSnapshotFromRow(r));
  }

  async pruneOldKvCacheFootprintSnapshots(
    cutoffTimestamp: number,
    connectionId?: string,
  ): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');
    if (connectionId) {
      return chunkedPostgresDelete(
        this.pool,
        'kv_cache_footprint_snapshots',
        'timestamp < $1 AND connection_id = $2',
        [cutoffTimestamp, connectionId],
      );
    }
    return chunkedPostgresDelete(this.pool, 'kv_cache_footprint_snapshots', 'timestamp < $1', [
      cutoffTimestamp,
    ]);
  }

  async saveKvCacheEngineSamples(samples: KvCacheEngineSample[]): Promise<void> {
    if (!this.pool) throw new Error('Database not initialized');
    if (samples.length === 0) return;
    const columns = 13;
    for (let offset = 0; offset < samples.length; offset += 500) {
      const chunk = samples.slice(offset, offset + 500);
      const values: unknown[] = [];
      const placeholders = chunk.map((s, i) => {
        values.push(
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
        const base = i * columns;
        return `(${Array.from({ length: columns }, (_, c) => `$${base + c + 1}`).join(', ')})`;
      });
      await this.pool.query(
        `INSERT INTO kv_cache_engine_samples
          (engine_id, connection_id, model_name, timestamp, requested_tokens, hit_tokens, lookup_tokens,
           lookup_hits, remote_read_bytes, remote_write_bytes, remote_read_requests, remote_write_requests,
           remote_ping_errors)
         VALUES ${placeholders.join(', ')}`,
        values,
      );
    }
  }

  async getKvCacheEngineSamples(query: KvCacheSampleQuery): Promise<KvCacheEngineSample[]> {
    if (!this.pool) throw new Error('Database not initialized');
    if (query.bucketMs)
      return this.getBucketedKvCacheEngineSamples(query, Math.ceil(query.bucketMs));
    const { where, params } = this.kvCacheSampleFilter(query);
    params.push(query.limit ?? 50_000);
    const result = await this.pool.query(
      `SELECT * FROM (
         SELECT * FROM kv_cache_engine_samples WHERE ${where.join(' AND ')}
         ORDER BY timestamp DESC, id DESC LIMIT $${params.length}
       ) AS recent ORDER BY timestamp ASC, id ASC`,
      params,
    );
    return result.rows.map((r) => this.kvCacheSampleFromRow(r));
  }

  private async getBucketedKvCacheEngineSamples(
    query: KvCacheSampleQuery,
    bucketMs: number,
  ): Promise<KvCacheEngineSample[]> {
    const { where, params } = this.kvCacheSampleFilter(query);
    params.push(bucketMs);
    const bucket = `$${params.length}::bigint`;
    params.push(query.limit ?? 50_000);
    const sums = KV_CACHE_SAMPLE_COUNTER_COLUMNS.map(
      (column) => `SUM(${column}) AS ${column}`,
    ).join(', ');
    const result = await this.pool!.query(
      `SELECT * FROM (
         SELECT engine_id, connection_id, model_name, (timestamp / ${bucket}) * ${bucket} AS bucket_ts, ${sums}
         FROM kv_cache_engine_samples WHERE ${where.join(' AND ')}
         GROUP BY engine_id, connection_id, model_name, bucket_ts
         ORDER BY bucket_ts DESC, engine_id DESC, model_name DESC LIMIT $${params.length}
       ) AS recent ORDER BY bucket_ts ASC, engine_id ASC, model_name ASC`,
      params,
    );
    return result.rows.map((r) => this.kvCacheSampleFromRow({ ...r, timestamp: r.bucket_ts }));
  }

  async getKvCacheSampleTotals(
    query: Omit<KvCacheSampleQuery, 'limit' | 'bucketMs'>,
  ): Promise<KvCacheSampleTotals> {
    if (!this.pool) throw new Error('Database not initialized');
    const { where, params } = this.kvCacheSampleFilter(query);
    const result = await this.pool.query(
      `SELECT COALESCE(SUM(requested_tokens), 0) AS requested, COALESCE(SUM(hit_tokens), 0) AS hit
       FROM kv_cache_engine_samples WHERE ${where.join(' AND ')}`,
      params,
    );
    return {
      requestedTokens: Number(result.rows[0].requested),
      hitTokens: Number(result.rows[0].hit),
    };
  }

  private kvCacheSampleFilter(query: Omit<KvCacheSampleQuery, 'limit' | 'bucketMs'>): {
    where: string[];
    params: unknown[];
  } {
    const params: unknown[] = [
      query.connectionId,
      query.from ?? 0,
      query.to ?? Number.MAX_SAFE_INTEGER,
    ];
    const where = ['connection_id = $1', 'timestamp >= $2', 'timestamp <= $3'];
    if (query.engineId !== undefined) {
      params.push(query.engineId);
      where.push(`engine_id = $${params.length}`);
    }
    if (query.modelName !== undefined) {
      params.push(query.modelName);
      where.push(`model_name = $${params.length}`);
    }
    return { where, params };
  }

  async pruneOldKvCacheEngineSamples(
    cutoffTimestamp: number,
    connectionId?: string,
  ): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');
    if (connectionId) {
      return chunkedPostgresDelete(
        this.pool,
        'kv_cache_engine_samples',
        'timestamp < $1 AND connection_id = $2',
        [cutoffTimestamp, connectionId],
      );
    }
    return chunkedPostgresDelete(this.pool, 'kv_cache_engine_samples', 'timestamp < $1', [
      cutoffTimestamp,
    ]);
  }

  async deleteKvCacheEngineSamples(engineId: string): Promise<void> {
    if (!this.pool) throw new Error('Database not initialized');
    await chunkedPostgresDelete(this.pool, 'kv_cache_engine_samples', 'engine_id = $1', [engineId]);
  }

  async saveKvCacheEngine(e: StoredKvCacheEngine): Promise<StoredKvCacheEngine> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      `INSERT INTO kv_cache_engines
        (id, connection_id, name, source, scrape_url, scrape_auth_header, scrape_auth_encrypted,
         otlp_engine_id, enabled, created_at, last_seen_at, last_error)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         scrape_url = EXCLUDED.scrape_url,
         scrape_auth_header = EXCLUDED.scrape_auth_header,
         scrape_auth_encrypted = EXCLUDED.scrape_auth_encrypted,
         otlp_engine_id = EXCLUDED.otlp_engine_id,
         enabled = EXCLUDED.enabled,
         last_seen_at = EXCLUDED.last_seen_at,
         last_error = EXCLUDED.last_error
       RETURNING *`,
      [
        e.id,
        e.connectionId,
        e.name,
        e.source,
        e.scrapeUrl,
        e.scrapeAuthHeader,
        e.scrapeAuthEncrypted,
        e.otlpEngineId,
        e.enabled,
        e.createdAt,
        e.lastSeenAt,
        e.lastError,
      ],
    );
    return this.kvCacheEngineFromRow(result.rows[0]);
  }

  async getKvCacheEngines(connectionId?: string): Promise<StoredKvCacheEngine[]> {
    if (!this.pool) throw new Error('Database not initialized');
    const result =
      connectionId === undefined
        ? await this.pool.query('SELECT * FROM kv_cache_engines ORDER BY created_at ASC')
        : await this.pool.query(
            'SELECT * FROM kv_cache_engines WHERE connection_id = $1 ORDER BY created_at ASC',
            [connectionId],
          );
    return result.rows.map((r) => this.kvCacheEngineFromRow(r));
  }

  async getKvCacheEngine(id: string): Promise<StoredKvCacheEngine | null> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query('SELECT * FROM kv_cache_engines WHERE id = $1', [id]);
    return result.rows.length === 0 ? null : this.kvCacheEngineFromRow(result.rows[0]);
  }

  async deleteKvCacheEngine(id: string): Promise<boolean> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query('DELETE FROM kv_cache_engines WHERE id = $1', [id]);
    return (result.rowCount ?? 0) > 0;
  }

  async getKvCacheSettings(connectionId: string): Promise<KvCacheSettings | null> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      'SELECT * FROM kv_cache_settings WHERE connection_id = $1',
      [connectionId],
    );
    if (result.rows.length === 0) return null;
    const row = result.rows[0];
    return {
      connectionId: row.connection_id,
      hitRateAlertEnabled: row.hit_rate_alert_enabled,
      hitRateThreshold: Number(row.hit_rate_threshold),
      evictionAlertEnabled: row.eviction_alert_enabled,
      updatedAt: Number(row.updated_at),
    };
  }

  async saveKvCacheSettings(settings: KvCacheSettings): Promise<KvCacheSettings> {
    if (!this.pool) throw new Error('Database not initialized');
    await this.pool.query(
      `INSERT INTO kv_cache_settings (connection_id, hit_rate_alert_enabled, hit_rate_threshold, eviction_alert_enabled, updated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (connection_id) DO UPDATE SET
         hit_rate_alert_enabled = EXCLUDED.hit_rate_alert_enabled,
         hit_rate_threshold = EXCLUDED.hit_rate_threshold,
         eviction_alert_enabled = EXCLUDED.eviction_alert_enabled,
         updated_at = EXCLUDED.updated_at`,
      [
        settings.connectionId,
        settings.hitRateAlertEnabled,
        settings.hitRateThreshold,
        settings.evictionAlertEnabled,
        settings.updatedAt,
      ],
    );
    return settings;
  }

  async deleteKvCacheConnectionData(connectionId: string): Promise<void> {
    if (!this.pool) throw new Error('Database not initialized');
    for (const table of [
      'kv_cache_footprint_snapshots',
      'kv_cache_engine_samples',
      'kv_cache_engines',
      'kv_cache_settings',
    ]) {
      await chunkedPostgresDelete(this.pool, table, 'connection_id = $1', [connectionId]);
    }
  }

  private mapSessionNamespaceRow(row: any): SessionNamespace {
    return {
      id: row.id,
      connectionId: row.connection_id,
      name: row.name,
      pattern: row.pattern,
      preset: row.preset,
      customSchema: row.custom_schema ?? null,
      oversizeThresholdBytes: Number(row.oversize_threshold_bytes),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  async listSessionNamespaces(connectionId: string): Promise<SessionNamespace[]> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      'SELECT * FROM session_explorer_namespaces WHERE connection_id = $1 ORDER BY created_at ASC, id ASC',
      [connectionId],
    );
    return result.rows.map((row) => this.mapSessionNamespaceRow(row));
  }

  async getSessionNamespace(connectionId: string, id: string): Promise<SessionNamespace | null> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      'SELECT * FROM session_explorer_namespaces WHERE connection_id = $1 AND id = $2',
      [connectionId, id],
    );
    return result.rows.length > 0 ? this.mapSessionNamespaceRow(result.rows[0]) : null;
  }

  async saveSessionNamespace(ns: SessionNamespace): Promise<SessionNamespace> {
    if (!this.pool) throw new Error('Database not initialized');
    await this.pool.query(
      `INSERT INTO session_explorer_namespaces
         (id, connection_id, name, pattern, preset, custom_schema, oversize_threshold_bytes, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         pattern = EXCLUDED.pattern,
         preset = EXCLUDED.preset,
         custom_schema = EXCLUDED.custom_schema,
         oversize_threshold_bytes = EXCLUDED.oversize_threshold_bytes,
         updated_at = EXCLUDED.updated_at
       WHERE session_explorer_namespaces.connection_id = EXCLUDED.connection_id`,
      [
        ns.id,
        ns.connectionId,
        ns.name,
        ns.pattern,
        ns.preset,
        ns.customSchema ? JSON.stringify(ns.customSchema) : null,
        ns.oversizeThresholdBytes,
        ns.createdAt,
        ns.updatedAt,
      ],
    );
    const saved = await this.getSessionNamespace(ns.connectionId, ns.id);
    if (!saved) throw new Error('Session namespace id belongs to another connection');
    return saved;
  }

  async deleteSessionNamespace(connectionId: string, id: string): Promise<boolean> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      'DELETE FROM session_explorer_namespaces WHERE connection_id = $1 AND id = $2',
      [connectionId, id],
    );
    return (result.rowCount ?? 0) > 0;
  }

  // Command Stats Sample Methods
  async saveCommandStatsSamples(
    samples: Omit<StoredCommandStatsSample, 'id' | 'connectionId'>[],
    connectionId: string,
  ): Promise<number> {
    if (!this.pool || samples.length === 0) return 0;

    const values: any[] = [];
    const placeholders: string[] = [];
    let paramIndex = 1;

    for (const s of samples) {
      const row: string[] = [];
      for (let i = 0; i < 12; i++) {
        row.push(`$${paramIndex++}`);
      }
      placeholders.push(`(${row.join(', ')})`);
      values.push(
        randomUUID(),
        connectionId,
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
    }

    const query = `
      INSERT INTO command_stats_samples
        (id, connection_id, command,
         calls_total, usec_total, usec_per_call, rejected_calls, failed_calls,
         calls_delta, usec_delta, interval_ms, captured_at)
      VALUES ${placeholders.join(', ')}
    `;
    const result = await this.pool.query(query, values);
    return result.rowCount ?? 0;
  }

  async getCommandStatsHistory(
    options: CommandStatsHistoryQueryOptions,
  ): Promise<StoredCommandStatsSample[]> {
    if (!this.pool) throw new Error('Database not initialized');

    const result = await this.pool.query(
      `SELECT id, connection_id, command,
              calls_total, usec_total, usec_per_call, rejected_calls, failed_calls,
              calls_delta, usec_delta, interval_ms, captured_at
       FROM command_stats_samples
       WHERE connection_id = $1 AND command = $2 AND captured_at >= $3 AND captured_at <= $4
       ORDER BY captured_at ASC
       LIMIT $5`,
      [
        options.connectionId,
        options.command,
        options.startTime,
        options.endTime,
        options.limit ?? 10_000,
      ],
    );

    return result.rows.map((row: any) => ({
      id: row.id,
      connectionId: row.connection_id,
      command: row.command,
      callsTotal: Number(row.calls_total),
      usecTotal: row.usec_total === null ? null : Number(row.usec_total),
      usecPerCall: row.usec_per_call === null ? null : Number(row.usec_per_call),
      rejectedCalls: row.rejected_calls === null ? null : Number(row.rejected_calls),
      failedCalls: row.failed_calls === null ? null : Number(row.failed_calls),
      callsDelta: Number(row.calls_delta),
      usecDelta: row.usec_delta === null ? null : Number(row.usec_delta),
      intervalMs: Number(row.interval_ms),
      capturedAt: Number(row.captured_at),
    }));
  }

  async pruneOldCommandStatsSamples(
    cutoffTimestamp: number,
    connectionId?: string,
  ): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedPostgresDelete(
        this.pool,
        'command_stats_samples',
        'captured_at < $1 AND connection_id = $2',
        [cutoffTimestamp, connectionId],
      );
    }

    return chunkedPostgresDelete(this.pool, 'command_stats_samples', 'captured_at < $1', [
      cutoffTimestamp,
    ]);
  }

  // Latency Stats Sample Methods (INFO latencystats)
  async saveLatencyStatsSamples(
    samples: Omit<StoredLatencyStatsSample, 'id' | 'connectionId'>[],
    connectionId: string,
  ): Promise<number> {
    if (!this.pool || samples.length === 0) return 0;

    const values: any[] = [];
    const placeholders: string[] = [];
    let paramIndex = 1;

    for (const s of samples) {
      const row: string[] = [];
      for (let i = 0; i < 8; i++) {
        row.push(`$${paramIndex++}`);
      }
      placeholders.push(`(${row.join(', ')})`);
      values.push(
        randomUUID(),
        connectionId,
        s.command,
        s.p50Us,
        s.p99Us,
        s.p999Us,
        s.serverVersion,
        s.capturedAt,
      );
    }

    const query = `
      INSERT INTO latency_stats_samples
        (id, connection_id, command, p50_us, p99_us, p999_us, server_version, captured_at)
      VALUES ${placeholders.join(', ')}
    `;
    const result = await this.pool.query(query, values);
    return result.rowCount ?? 0;
  }

  async getLatencyStatsHistory(
    options: LatencyStatsHistoryQueryOptions,
  ): Promise<StoredLatencyStatsSample[]> {
    if (!this.pool) throw new Error('Database not initialized');

    const params: (string | number)[] = [options.connectionId];
    let commandFilter = '';
    if (options.command) {
      params.push(options.command);
      commandFilter = `AND command = $${params.length}`;
    }
    params.push(options.startTime, options.endTime, options.limit ?? 10_000);
    const startIdx = params.length - 2;

    // Keep the most-recent `limit` rows PER COMMAND (ROW_NUMBER partitioned by command), then
    // return them ascending. A single global LIMIT would split its budget across all commands,
    // starving per-command baselines on busy instances; DESC inside the partition keeps the
    // newest rows (the guard relies on freshness/version/consecutive logic). With a command
    // filter the partition is that one command, so behaviour is unchanged.
    const result = await this.pool.query(
      `SELECT id, connection_id, command, p50_us, p99_us, p999_us, server_version, captured_at
       FROM (
         SELECT id, connection_id, command, p50_us, p99_us, p999_us, server_version, captured_at,
                ROW_NUMBER() OVER (PARTITION BY command ORDER BY captured_at DESC) AS rn
         FROM latency_stats_samples
         WHERE connection_id = $1 ${commandFilter} AND captured_at >= $${startIdx} AND captured_at <= $${startIdx + 1}
       ) ranked
       WHERE rn <= $${startIdx + 2}
       ORDER BY captured_at ASC`,
      params,
    );

    return result.rows.map((row: any) => ({
      id: row.id,
      connectionId: row.connection_id,
      command: row.command,
      p50Us: Number(row.p50_us),
      p99Us: Number(row.p99_us),
      p999Us: Number(row.p999_us),
      serverVersion: row.server_version,
      capturedAt: Number(row.captured_at),
    }));
  }

  async pruneOldLatencyStatsSamples(
    cutoffTimestamp: number,
    connectionId?: string,
  ): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedPostgresDelete(
        this.pool,
        'latency_stats_samples',
        'captured_at < $1 AND connection_id = $2',
        [cutoffTimestamp, connectionId],
      );
    }

    return chunkedPostgresDelete(this.pool, 'latency_stats_samples', 'captured_at < $1', [
      cutoffTimestamp,
    ]);
  }

  async saveReplicationDivergenceWindows(
    windows: Omit<StoredReplicationDivergenceWindow, 'id' | 'connectionId'>[],
    connectionId: string,
  ): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');
    if (windows.length === 0) return 0;

    const values: unknown[] = [];
    const placeholders: string[] = [];
    for (const w of windows) {
      const base = values.length;
      placeholders.push(`(${Array.from({ length: 10 }, (_, i) => `$${base + i + 1}`).join(', ')})`);
      values.push(
        randomUUID(),
        connectionId,
        w.replicaAddr,
        w.windowStart,
        w.windowEnd,
        w.gapBytes,
        w.bytesPerSec,
        w.secondsBehind,
        w.replicaGapBytes,
        w.replicaView,
      );
    }

    const result = await this.pool.query(
      `INSERT INTO replication_divergence_windows
         (id, connection_id, replica_addr, window_start, window_end, gap_bytes, bytes_per_sec, seconds_behind,
          replica_gap_bytes, replica_view)
       VALUES ${placeholders.join(', ')}
       ON CONFLICT (connection_id, replica_addr, window_start, window_end) DO NOTHING`,
      values,
    );
    return result.rowCount ?? 0;
  }

  async getReplicationDivergenceWindows(
    options: ReplicationDivergenceWindowQueryOptions,
  ): Promise<StoredReplicationDivergenceWindow[]> {
    if (!this.pool) throw new Error('Database not initialized');

    const params: (string | number)[] = [options.connectionId];
    let replicaFilter = '';
    if (options.replicaAddr) {
      params.push(options.replicaAddr);
      replicaFilter = `AND replica_addr = $${params.length}`;
    }
    params.push(options.startTime, options.endTime, options.limit ?? 10_000);
    const startIdx = params.length - 2;

    const result = await this.pool.query(
      `SELECT id, connection_id, replica_addr, window_start, window_end, gap_bytes, bytes_per_sec, seconds_behind,
              replica_gap_bytes, replica_view
       FROM (
         SELECT *, ROW_NUMBER() OVER (PARTITION BY replica_addr ORDER BY window_end DESC) AS rn
         FROM replication_divergence_windows
         WHERE connection_id = $1 ${replicaFilter} AND window_end >= $${startIdx} AND window_end <= $${startIdx + 1}
       ) ranked
       WHERE rn <= $${startIdx + 2}
       ORDER BY window_end ASC`,
      params,
    );
    const rows = result.rows;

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
    if (!this.pool) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedPostgresDelete(
        this.pool,
        'replication_divergence_windows',
        'window_end < $1 AND connection_id = $2',
        [cutoffTimestamp, connectionId],
      );
    }

    return chunkedPostgresDelete(this.pool, 'replication_divergence_windows', 'window_end < $1', [cutoffTimestamp]);
  }

  // AI Cache/Memory Sample Methods
  async saveAiCacheSamples(
    samples: Omit<StoredAiCacheSample, 'id' | 'connectionId'>[],
    connectionId: string,
  ): Promise<number> {
    if (!this.pool || samples.length === 0) return 0;

    const values: any[] = [];
    const placeholders: string[] = [];
    let paramIndex = 1;

    for (const s of samples) {
      const row: string[] = [];
      for (let i = 0; i < 15; i++) {
        row.push(`$${paramIndex++}`);
      }
      placeholders.push(`(${row.join(', ')})`);
      values.push(
        randomUUID(),
        connectionId,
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
    }

    const query = `
      INSERT INTO ai_cache_samples
        (id, connection_id, instance_field, instance_name, kind, timestamp,
         hits, misses, hit_rate, cost_saved_micros, evictions, items, index_bytes, threshold, extra)
      VALUES ${placeholders.join(', ')}
    `;
    const result = await this.pool.query(query, values);
    return result.rowCount ?? 0;
  }

  async getAiCacheHistory(options: AiCacheHistoryQueryOptions): Promise<StoredAiCacheSample[]> {
    if (!this.pool) throw new Error('Database not initialized');

    const filters: string[] = [];
    const params: (string | number)[] = [];
    if (options.connectionId) {
      params.push(options.connectionId);
      filters.push(`connection_id = $${params.length}`);
    }
    if (options.instanceField) {
      params.push(options.instanceField);
      filters.push(`instance_field = $${params.length}`);
    }
    if (options.kind) {
      params.push(options.kind);
      filters.push(`kind = $${params.length}`);
    }
    if (options.startTime !== undefined) {
      params.push(options.startTime);
      filters.push(`timestamp >= $${params.length}`);
    }
    if (options.endTime !== undefined) {
      params.push(options.endTime);
      filters.push(`timestamp <= $${params.length}`);
    }
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
    params.push(options.limit ?? 10_000);
    const limitIdx = params.length;

    // Most-recent `limit` rows PER INSTANCE, returned ascending (see latency_stats_samples).
    const result = await this.pool.query(
      `SELECT id, connection_id, instance_field, instance_name, kind, timestamp,
              hits, misses, hit_rate, cost_saved_micros, evictions, items, index_bytes, threshold, extra
       FROM (
         SELECT *, ROW_NUMBER() OVER (PARTITION BY instance_field ORDER BY timestamp DESC) AS rn
         FROM ai_cache_samples
         ${where}
       ) ranked
       WHERE rn <= $${limitIdx}
       ORDER BY timestamp ASC`,
      params,
    );

    return result.rows.map((row: any) => ({
      id: row.id,
      connectionId: row.connection_id,
      instanceField: row.instance_field,
      instanceName: row.instance_name,
      kind: row.kind,
      timestamp: Number(row.timestamp),
      hits: Number(row.hits),
      misses: Number(row.misses),
      hitRate: row.hit_rate === null ? null : Number(row.hit_rate),
      costSavedMicros: Number(row.cost_saved_micros),
      evictions: Number(row.evictions),
      items: row.items === null ? null : Number(row.items),
      indexBytes: row.index_bytes === null ? null : Number(row.index_bytes),
      threshold: row.threshold === null ? null : Number(row.threshold),
      extra: row.extra,
    }));
  }

  async pruneOldAiCacheSamples(cutoffTimestamp: number, connectionId?: string): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedPostgresDelete(
        this.pool,
        'ai_cache_samples',
        'timestamp < $1 AND connection_id = $2',
        [cutoffTimestamp, connectionId],
      );
    }

    return chunkedPostgresDelete(this.pool, 'ai_cache_samples', 'timestamp < $1', [
      cutoffTimestamp,
    ]);
  }

  // OTLP Trace Methods
  async saveOtelSpans(spans: StoredOtelSpan[]): Promise<number> {
    if (!this.pool || spans.length === 0) return 0;

    // Dedupe by (trace_id, span_id) — last wins — because a single multi-row
    // INSERT ... ON CONFLICT DO UPDATE errors ("cannot affect row a second time")
    // if the same key appears twice in one batch (a malformed/duplicated export).
    const deduped = new Map<string, StoredOtelSpan>();
    for (const s of spans) deduped.set(`${s.traceId} ${s.spanId}`, s);
    spans = [...deduped.values()];

    const values: any[] = [];
    const placeholders: string[] = [];
    let p = 1;
    for (const s of spans) {
      const row: string[] = [];
      for (let i = 0; i < 15; i++) row.push(`$${p++}`);
      placeholders.push(`(${row.join(', ')})`);
      values.push(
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
    }

    const query = `
      INSERT INTO otel_spans
        (trace_id, span_id, parent_span_id, name, scope_name, service_name, kind,
         start_time_unix_nano, end_time_unix_nano, start_time_ms, duration_ns,
         status_code, status_message, attributes, ingested_at)
      VALUES ${placeholders.join(', ')}
      ON CONFLICT (trace_id, span_id) DO UPDATE SET
        parent_span_id = EXCLUDED.parent_span_id,
        name = EXCLUDED.name,
        scope_name = EXCLUDED.scope_name,
        service_name = EXCLUDED.service_name,
        kind = EXCLUDED.kind,
        start_time_unix_nano = EXCLUDED.start_time_unix_nano,
        end_time_unix_nano = EXCLUDED.end_time_unix_nano,
        start_time_ms = EXCLUDED.start_time_ms,
        duration_ns = EXCLUDED.duration_ns,
        status_code = EXCLUDED.status_code,
        status_message = EXCLUDED.status_message,
        attributes = EXCLUDED.attributes,
        ingested_at = EXCLUDED.ingested_at
    `;
    const result = await this.pool.query(query, values);
    await this.maybeEnforceOtelSpanCapOnSave(spans.length);
    return result.rowCount ?? 0;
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
    if (!this.pool) throw new Error('Database not initialized');

    // Filter whole traces by their trace-level start / service (subquery on
    // grouped traces), then aggregate ALL spans of the matching traces, so a
    // boundary trace still gets a complete summary rather than a partial one.
    const having: string[] = [];
    const params: (string | number)[] = [];
    if (options.startTime !== undefined) {
      params.push(options.startTime);
      having.push(`MIN(start_time_ms) >= $${params.length}`);
    }
    if (options.endTime !== undefined) {
      params.push(options.endTime);
      having.push(`MIN(start_time_ms) <= $${params.length}`);
    }
    if (options.service) {
      params.push(options.service);
      having.push(`SUM(CASE WHEN service_name = $${params.length} THEN 1 ELSE 0 END) > 0`);
    }
    const traceFilter = having.length
      ? `WHERE trace_id IN (SELECT trace_id FROM otel_spans GROUP BY trace_id HAVING ${having.join(' AND ')})`
      : '';
    params.push(options.limit ?? 100);

    const result = await this.pool.query(
      `SELECT
         trace_id,
         MIN(start_time_ms) AS start_time_ms,
         COUNT(*) AS span_count,
         SUM(CASE WHEN scope_name LIKE '@betterdb/%' THEN 1 ELSE 0 END) AS betterdb_span_count,
         BOOL_OR(status_code = 2) AS has_error,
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
       LIMIT $${params.length}`,
      params,
    );

    return result.rows.map((row: any) => ({
      traceId: row.trace_id,
      rootName: row.root_name ?? null,
      serviceName: row.service_name ?? null,
      startTimeMs: Number(row.start_time_ms),
      durationNs: Number(row.duration_ns ?? 0),
      spanCount: Number(row.span_count),
      betterdbSpanCount: Number(row.betterdb_span_count),
      hasError: row.has_error === true,
    }));
  }

  async getOtelTraceSpans(traceId: string): Promise<StoredOtelSpan[]> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      `SELECT * FROM otel_spans WHERE trace_id = $1
       ORDER BY start_time_ms ASC, start_time_unix_nano ASC`,
      [traceId],
    );
    return result.rows.map((row: any) => ({
      traceId: row.trace_id,
      spanId: row.span_id,
      parentSpanId: row.parent_span_id ?? null,
      name: row.name,
      scopeName: row.scope_name,
      serviceName: row.service_name ?? null,
      kind: Number(row.kind),
      startTimeUnixNano: row.start_time_unix_nano,
      endTimeUnixNano: row.end_time_unix_nano,
      startTimeMs: Number(row.start_time_ms),
      durationNs: Number(row.duration_ns),
      statusCode: Number(row.status_code),
      statusMessage: row.status_message ?? null,
      attributes: row.attributes,
      ingestedAt: Number(row.ingested_at),
    }));
  }

  async pruneOldOtelSpans(cutoffTimestamp: number): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');
    // Prune whole traces (never split one) by the server-stamped ingest time,
    // NOT the sender-supplied start time: start_time_ms comes from the OTLP
    // payload, so keying retention on it let a far-future value make spans
    // permanently un-prunable (unbounded growth via the public ingest route).
    // One statement per batch: the uncorrelated LIMIT subquery is evaluated
    // once under the statement's snapshot and the outer DELETE removes ALL
    // spans of the selected traces, so no trace is ever split and each
    // transaction stays small. Terminate on an empty batch (row counts count
    // spans, not traces, so a short batch proves nothing).
    const TRACE_BATCH = 1_000;
    let total = 0;
    for (;;) {
      const result = await this.pool.query(
        `DELETE FROM otel_spans WHERE trace_id IN (
           SELECT DISTINCT trace_id FROM otel_spans WHERE ingested_at < $1 LIMIT $2
         )`,
        [cutoffTimestamp, TRACE_BATCH],
      );
      const changes = result.rowCount ?? 0;
      if (changes === 0) break;
      total += changes;
    }
    total += await this.enforceOtelSpanCap();
    return total;
  }

  /**
   * Build idx_otel_ingested (the index retention and the span cap both scan)
   * CONCURRENTLY, outside createSchema's transactional batch. CONCURRENTLY
   * cannot run inside a transaction block, so it lives here as its own
   * autocommit statement; in exchange it does not hold a write lock while it
   * builds, which on an already-flooded otel_spans table would otherwise stall
   * ingestion at startup. Best-effort: if the concurrent build fails, fall
   * back to a plain blocking build so the index is guaranteed present;
   * retention correctness outweighs the one-time lock.
   *
   * A concurrent build that fails partway (or whose process dies mid-build)
   * leaves an INVALID index under the name, and IF NOT EXISTS would then skip
   * it on this and every later boot, leaving the cap probe and the retention
   * delete on full scans. So an invalid index is dropped before each build.
   * An index that is still being built concurrently also reads as invalid,
   * so only one replica per schema builds at a time (session advisory lock);
   * a replica that finds the lock held skips, since the holder is building
   * the index.
   */
  private async ensureOtelIngestedIndex(): Promise<void> {
    if (!this.pool) return;
    // Awaited at startup, before close() can run, so a pooled client is fine.
    const client = await this.pool.connect();
    try {
      await this.ensureIndexConcurrently(client, 'idx_otel_ingested', 'otel_spans', 'ingested_at');
    } finally {
      client.release();
    }
  }

  /**
   * Move the slow/command log tables to their run-id keys without blocking
   * writers on a large table: the widened unique key is built CONCURRENTLY and
   * attached as a constraint, and only then are the narrower constraints (which
   * would reject the same id from another process) dropped. A table without any
   * unique key is deduplicated on the new key first. Rows with a run id
   * also get a partial unique index on (id, run id), so one process read through
   * two addresses is stored once; rows duplicated that way are collapsed first.
   * Only this schema's constraints are considered.
   *
   * If a CONCURRENTLY build fails, the build falls back to a blocking one that
   * holds a SHARE lock, so log inserts from other replicas wait until it ends.
   * That wait is not bounded on purpose: a build given up on a timeout would
   * leave the tables on their old keys until the next start, storing one
   * process's entries again under each address it is read through.
   *
   * The constraints dropped below are the ones the previous version's inserts
   * name. Stop that version before this one starts. Leaving it running makes
   * every slow log and command log insert fail until it is replaced. See
   * docs/updating.md.
   */
  private async migrateLogSourceKeys(): Promise<void> {
    if (!this.pool) return;
    const tables = [
      {
        table: 'slow_log_entries',
        constraint: 'slow_log_entries_id_host_port_run_conn_key',
        columns: ['slowlog_id', 'source_host', 'source_port', 'source_run_id', 'connection_id'],
      },
      {
        table: 'command_log_entries',
        constraint: 'command_log_entries_id_type_host_port_run_conn_key',
        columns: ['commandlog_id', 'log_type', 'source_host', 'source_port', 'source_run_id', 'connection_id'],
      },
    ];
    const uniqueConstraints = `
      SELECT c.conname, c.conkey @> ARRAY(
               SELECT attnum FROM pg_attribute WHERE attrelid = t.oid AND attname = ANY($2::text[])
             ) AS covers,
             c.conkey @> ARRAY(
               SELECT attnum FROM pg_attribute WHERE attrelid = t.oid AND attname = 'source_run_id'
             ) AS has_run_id
      FROM pg_constraint c
      JOIN pg_class t ON c.conrelid = t.oid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE t.relname = $1 AND n.nspname = current_schema() AND c.contype = 'u'`;

    const client = await this.pool.connect();
    try {
      for (const { table, constraint, columns } of tables) {
        let existing = (await client.query(uniqueConstraints, [table, columns])).rows;
        if (!existing.some((row) => row.covers)) {
          // Any unique key these tables had is narrower than the new one, so
          // only a table with none at all (created before the first) can hold
          // rows the new key rejects; keep the first copy of each.
          if (existing.length === 0) {
            await client.query(
              `DELETE FROM ${table} a USING ${table} b
               WHERE a.pk > b.pk AND ${columns.map((column) => `a.${column} = b.${column}`).join(' AND ')}`,
            );
          }
          const built = await this.ensureIndexConcurrently(client, constraint, table, columns.join(', '), {
            unique: true,
          });
          if (!built) await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS ${constraint} ON ${table}(${columns.join(', ')})`);
          await client.query(`ALTER TABLE ${table} ADD CONSTRAINT ${constraint} UNIQUE USING INDEX ${constraint}`);
          existing = (await client.query(uniqueConstraints, [table, columns])).rows;
        }
        for (const row of existing) {
          if (!row.has_run_id) await client.query(`ALTER TABLE ${table} DROP CONSTRAINT ${row.conname}`);
        }
      }

      for (const { table, index, columns } of LOG_RUN_ID_UNIQUE_INDEXES) {
        if (await this.isIndexValid(client, index, table)) continue;
        await client.query(
          `DELETE FROM ${table} a USING ${table} b
           WHERE a.source_run_id <> '' AND a.pk > b.pk
             AND ${columns
               .split(', ')
               .map((column) => `a.${column} = b.${column}`)
               .join(' AND ')}`,
        );
        const built = await this.ensureIndexConcurrently(client, index, table, columns, {
          unique: true,
          where: "source_run_id <> ''",
        });
        if (!built) {
          await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS ${index} ON ${table}(${columns}) WHERE source_run_id <> ''`);
        }
      }
    } finally {
      client.release();
    }
  }

  /**
   * A connection outside the pool with the pool's settings (connection
   * string, SSL) and, like the pool's on-connect hook, the schema's
   * search_path. Used for builds close() must be able to cut short: pool.end()
   * waits for every checked-out client, so a pooled build would hang shutdown.
   */
  private async openDedicatedClient(): Promise<Client> {
    if (!this.clientConfig) throw new Error('Database not initialized');
    const client = new Client(this.clientConfig);
    // An error on an idle dedicated connection must not crash the process.
    client.on('error', (err: unknown) => {
      if (!this.closing) {
        console.warn(
          `Index build connection error: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });
    await client.connect();
    const schemaName = this.config.schema;
    if (schemaName) {
      try {
        await client.query(`SET search_path TO ${schemaName}, public`);
      } catch (error) {
        await client.end().catch(() => undefined);
        throw error;
      }
    }
    return client;
  }

  /**
   * Build the (connection_id, captured_at) indexes every bounded client
   * analytics and audit read relies on, and the anomaly correlation scope
   * indexes. Called fire-and-forget from
   * initialize(): on a multi-million-row table the build takes minutes, and
   * CONCURRENTLY keeps writers flowing while it runs. Until it completes,
   * isClientSnapshotIndexReady() reports false.
   *
   * When another session holds an index's build lock this does not give up:
   * during a rolling update that holder may be an old pod terminated
   * mid-build, leaving the index INVALID with nobody left to rebuild it. So
   * it waits (indexLockRetryMs), then finishes if the index has turned valid
   * and otherwise tries the lock again, until it builds the index or close()
   * is called.
   */
  private async ensureAnalyticsIndexes(): Promise<void> {
    const indexes: Array<[string, string, string]> = [
      ['idx_client_connection_captured', 'client_snapshots', 'connection_id, captured_at'],
      ['idx_acl_connection_captured', 'acl_audit', 'connection_id, captured_at'],
      ['idx_anomaly_events_scope', 'anomaly_events', 'scope_id, timestamp DESC'],
      ['idx_correlated_groups_scope', 'correlated_anomaly_groups', 'scope_id, timestamp DESC'],
      [
        'idx_slowlog_connection_source',
        'slow_log_entries',
        'connection_id, source_run_id, source_host, source_port, slowlog_id',
      ],
      [
        'idx_commandlog_connection_source',
        'command_log_entries',
        'log_type, connection_id, source_run_id, source_host, source_port, commandlog_id',
      ],
    ];
    if (this.closing) return;
    // A dedicated connection, not a pooled one, so close() can end it
    // without waiting for the build (see close()).
    const client = await this.openDedicatedClient();
    let pid: number | null;
    try {
      const result = await client.query('SELECT pg_backend_pid() AS pid');
      pid = result.rows[0]?.pid ?? null;
    } catch (error) {
      await client.end().catch(() => undefined);
      throw error;
    }
    if (this.closing) {
      await client.end().catch(() => undefined);
      return;
    }
    this.indexBuildClient = client;
    this.indexBuildPid = pid;
    try {
      for (const [indexName, tableName, columns] of indexes) {
        const started = Date.now();
        console.log(`Ensuring index ${indexName} on ${tableName}(${columns})`);
        let waiting = false;
        for (;;) {
          if (this.closing) return;
          // Never overlap a schema transaction (see initialize); released right
          // after the attempt so the retry wait below does not hold it.
          const schemaLockKey = await this.acquireSchemaSetupLock(client, {
            purpose: `index build ${indexName}`,
          });
          let built: boolean;
          try {
            if (this.closing) return;
            built = await this.ensureIndexConcurrently(client, indexName, tableName, columns);
          } finally {
            // A closed connection has already released its session lock.
            if (!this.closing) await client.query('SELECT pg_advisory_unlock($1)', [schemaLockKey]);
          }
          if (built) {
            console.log(`Index ${indexName} ready after ${Date.now() - started}ms`);
            break;
          }
          if (!waiting) {
            waiting = true;
            console.log(
              `Index ${indexName} is being built by another instance; re-checking every ${this.indexLockRetryMs()}ms`,
            );
          }
          await this.waitForIndexLockRetry();
          if (this.closing) return;
          if (await this.isIndexValid(client, indexName, tableName)) {
            console.log(
              `Index ${indexName} was built by another instance; ready after ${Date.now() - started}ms`,
            );
            break;
          }
        }
      }
    } finally {
      if (this.indexBuildClient === client) {
        this.indexBuildClient = null;
        this.indexBuildPid = null;
        await client.end().catch(() => undefined);
      }
    }
  }

  /**
   * Take the schema-setup advisory lock (SCHEMA_SETUP_LOCK_SQL) on `client`'s
   * session and return its key; the caller unlocks it on the same client.
   *
   * Polls pg_try_advisory_lock rather than blocking in pg_advisory_lock: a
   * session blocked in pg_advisory_lock sits inside a statement with an open
   * snapshot, and CREATE INDEX CONCURRENTLY run by the lock holder waits for
   * every older snapshot to end, so the two would deadlock. Each try returns
   * at once, so the holder's build is never left waiting on a waiter.
   * Rejects once close() has been called (or ended the connection), and, when
   * a deadline is given, once the wait exceeds it. Logs every
   * SCHEMA_SETUP_LOCK_LOG_MS while waiting so a replica stuck behind another
   * session's index build says so instead of sitting silently unready.
   */
  private async acquireSchemaSetupLock(
    client: ClientBase,
    options: { purpose: string; deadlineMs?: number },
  ): Promise<number> {
    const started = Date.now();
    let lastLog = started;
    for (;;) {
      const result = await client.query(SCHEMA_SETUP_LOCK_SQL);
      if (result.rows[0]?.locked) return result.rows[0].key;
      if (this.closing) throw new Error('PostgreSQL adapter is closing');
      const now = Date.now();
      if (options.deadlineMs !== undefined && now - started >= options.deadlineMs) {
        throw new Error(
          `Timed out after ${Math.round((now - started) / 1000)}s waiting for the schema-setup lock ` +
            `(${options.purpose}): another session is still running schema setup or an analytics ` +
            `index build on this schema. Startup can be retried once it finishes.`,
        );
      }
      if (now - lastLog >= SCHEMA_SETUP_LOCK_LOG_MS) {
        lastLog = now;
        console.log(
          `Waiting ${Math.round((now - started) / 1000)}s for the schema-setup lock (${options.purpose}): ` +
            'another session is running schema setup or an analytics index build',
        );
      }
      await new Promise((resolve) => setTimeout(resolve, SCHEMA_SETUP_LOCK_POLL_MS));
    }
  }

  /**
   * Build `indexName ON tableName(columns)` CONCURRENTLY, outside
   * createSchema's transactional batch. CONCURRENTLY cannot run inside a
   * transaction block, so it runs here as its own autocommit statement; in
   * exchange it does not hold a write lock while it builds, which on an
   * already-large table would otherwise stall writers at startup. Best-effort:
   * if the concurrent build fails, fall back to a plain blocking build so the
   * index is guaranteed present; read correctness outweighs the one-time lock.
   *
   * A concurrent build that fails partway (or whose process dies mid-build)
   * leaves an INVALID index under the name, and IF NOT EXISTS would then skip
   * it on this and every later boot, leaving the reads it serves on full
   * scans. So an invalid index is dropped before each build. An index that is
   * still being built concurrently also reads as invalid, so only one replica
   * per schema builds at a time (session advisory lock); a replica that finds
   * the lock held returns false, and its caller decides whether to wait and
   * retry (ensureAnalyticsIndexes) or skip (ensureOtelIngestedIndex).
   *
   * Identifiers are trusted constants from this file, never user input.
   * Runs on the caller's connection (the session advisory lock is bound to
   * it). Returns false when another session held the lock and nothing was done.
   */
  private async ensureIndexConcurrently(
    client: ClientBase,
    indexName: string,
    tableName: string,
    columns: string,
    options: { unique?: boolean; where?: string } = {},
  ): Promise<boolean> {
    // Keyed on this schema's table oid, not a constant: advisory locks are
    // database-wide, so with per-tenant schemas in one database a shared key
    // would let tenant A's build make tenant B skip its own.
    const lock = await client.query(
      `SELECT key, pg_try_advisory_lock(key) AS locked FROM (
         SELECT hashtext($1::text || $2::regclass::oid) AS key
       ) k`,
      [`betterdb.${indexName}:`, tableName],
    );
    if (!lock.rows[0]?.locked) return false;
    const lockKey: number = lock.rows[0].key;
    const unique = options.unique ? 'UNIQUE ' : '';
    const where = options.where ? ` WHERE ${options.where}` : '';
    try {
      try {
        await this.dropInvalidIndex(client, indexName, tableName, true);
        await client.query(
          `CREATE ${unique}INDEX CONCURRENTLY IF NOT EXISTS ${indexName} ON ${tableName}(${columns})${where}`,
        );
      } catch (error) {
        // close() ended the connection: nothing to fall back on.
        if (this.closing) throw error;
        console.warn(
          `CONCURRENT build of ${indexName} failed, falling back to a blocking build, which takes a ` +
            `SHARE lock on ${tableName} (blocking its writes) for the build's duration: ${
              error instanceof Error ? error.message : String(error)
            }`,
        );
        // The failed concurrent build may have left its own invalid index.
        await this.dropInvalidIndex(client, indexName, tableName, false);
        await client.query(`CREATE ${unique}INDEX IF NOT EXISTS ${indexName} ON ${tableName}(${columns})${where}`);
      }
    } finally {
      // A closed connection has already released its session lock.
      if (!this.closing) await client.query('SELECT pg_advisory_unlock($1)', [lockKey]);
    }
    return true;
  }

  private indexLockRetryMs(): number {
    return this.config.indexLockRetryMs ?? ANALYTICS_INDEX_LOCK_RETRY_MS;
  }

  /** Sleep indexLockRetryMs, resolving early when close() is called. */
  private waitForIndexLockRetry(): Promise<void> {
    if (this.closing) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        if (this.indexRetryTimer) clearTimeout(this.indexRetryTimer);
        this.indexRetryTimer = null;
        this.indexRetryWake = null;
        resolve();
      };
      this.indexRetryWake = done;
      this.indexRetryTimer = setTimeout(done, this.indexLockRetryMs());
      this.indexRetryTimer.unref?.();
    });
  }

  /** Drop `indexName` on `tableName` if it exists but is INVALID (see ensureIndexConcurrently). */
  private async dropInvalidIndex(
    client: ClientBase,
    indexName: string,
    tableName: string,
    concurrently: boolean,
  ): Promise<void> {
    // Resolve the index through its table, so with a per-tenant schema this
    // never looks at (or drops) another schema's index of the same name.
    const result = await client.query(
      `SELECT quote_ident(n.nspname) AS schema_name, i.indisvalid AS valid
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE i.indrelid = $1::regclass AND c.relname = $2`,
      [tableName, indexName],
    );
    const row = result.rows[0];
    if (!row || row.valid) return;
    console.warn(`${indexName} is INVALID (an earlier build was interrupted); rebuilding it`);
    await client.query(
      `DROP INDEX ${concurrently ? 'CONCURRENTLY ' : ''}IF EXISTS ${row.schema_name}.${indexName}`,
    );
  }

  /**
   * Hard backstop for the public ingest route: time-based retention cannot
   * bound the store within the window, so after the time prune, evict whole
   * traces oldest-ingested-first until the span count is back under the cap.
   */
  private async enforceOtelSpanCap(): Promise<number> {
    if (!this.pool) return 0;
    const cap = otelSpanCap();
    const lowWater = otelSpanLowWaterMark(cap);
    let total = 0;
    for (;;) {
      const countResult = await this.pool.query('SELECT COUNT(*)::int AS c FROM otel_spans');
      const count = countResult.rows[0]?.c ?? 0;
      if (count <= cap) break;
      // Find the ingested_at boundary that leaves ~lowWater newest spans, then
      // evict whole traces with any span at or below it. The boundary probe and
      // the delete's inner filter both ride idx_otel_ingested / idx_otel_trace,
      // so a pass costs O(spans removed) rather than the full-table
      // `GROUP BY trace_id ORDER BY MIN(ingested_at)` the old per-500-trace loop
      // ran every pass — minutes of blocking at a large OTEL_MAX_RETAINED_SPANS.
      // Draining to the low-water mark keeps the amortized cost down under a
      // sustained flood. (Concurrent saves on separate replicas can each run a
      // pass; the deletes are idempotent and both target the oldest spans, so
      // they converge near the low-water mark rather than far below it.)
      const boundaryResult = await this.pool.query(
        'SELECT ingested_at FROM otel_spans ORDER BY ingested_at ASC LIMIT 1 OFFSET $1',
        [count - lowWater],
      );
      const boundary = boundaryResult.rows[0]?.ingested_at;
      if (boundary === undefined || boundary === null) break;
      // `<=` so a flood stamping many spans the same millisecond still makes
      // progress (whole-trace eviction may overshoot the low-water mark — the
      // price of never splitting a trace).
      const result = await this.pool.query(
        `DELETE FROM otel_spans WHERE trace_id IN (
           SELECT DISTINCT trace_id FROM otel_spans WHERE ingested_at <= $1
         )`,
        [boundary],
      );
      const changes = result.rowCount ?? 0;
      if (changes === 0) break;
      total += changes;
    }
    return total;
  }

  // Vector Index Snapshot Methods
  async saveVectorIndexSnapshots(
    snapshots: VectorIndexSnapshot[],
    connectionId: string,
  ): Promise<number> {
    if (!this.pool || snapshots.length === 0) return 0;

    const values: any[] = [];
    const placeholders: string[] = [];
    let paramIndex = 1;

    for (const snapshot of snapshots) {
      const placeholderRow: string[] = [];
      for (let i = 0; i < 13; i++) {
        placeholderRow.push(`$${paramIndex++}`);
      }
      placeholders.push(`(${placeholderRow.join(', ')})`);
      values.push(
        snapshot.id,
        snapshot.timestamp,
        connectionId,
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
    }

    const query = `
      INSERT INTO vector_index_snapshots (
        id, timestamp, connection_id, index_name,
        num_docs, num_records, num_deleted_docs,
        indexing_failures, indexing_failures_delta,
        percent_indexed, indexing_state, total_indexing_time,
        memory_size_mb
      )
      VALUES ${placeholders.join(', ')}
      ON CONFLICT (id) DO NOTHING
    `;

    const result = await this.pool.query(query, values);
    return result.rowCount ?? 0;
  }

  async getVectorIndexSnapshots(
    options: VectorIndexSnapshotQueryOptions = {},
  ): Promise<VectorIndexSnapshot[]> {
    if (!this.pool) throw new Error('Database not initialized');

    const conditions: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;

    if (options.connectionId) {
      conditions.push(`connection_id = $${paramIndex++}`);
      params.push(options.connectionId);
    }
    if (options.indexName) {
      conditions.push(`index_name = $${paramIndex++}`);
      params.push(options.indexName);
    }
    if (options.startTime) {
      conditions.push(`timestamp >= $${paramIndex++}`);
      params.push(options.startTime);
    }
    if (options.endTime) {
      conditions.push(`timestamp <= $${paramIndex++}`);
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
      LIMIT $${paramIndex++}
    `;
    params.push(limit);

    const result = await this.pool.query(query, params);
    return result.rows.map((row: any) => ({
      id: row.id,
      timestamp: Number(row.timestamp),
      connectionId: row.connection_id,
      indexName: row.index_name,
      numDocs: Number(row.num_docs),
      numRecords: Number(row.num_records ?? 0),
      numDeletedDocs: Number(row.num_deleted_docs ?? 0),
      indexingFailures: Number(row.indexing_failures ?? 0),
      indexingFailuresDelta: Number(row.indexing_failures_delta ?? 0),
      percentIndexed: Number(row.percent_indexed ?? 0),
      indexingState: row.indexing_state ?? 'indexed',
      totalIndexingTime: Number(row.total_indexing_time ?? 0),
      memorySizeMb: Number(row.memory_size_mb),
    }));
  }

  async pruneOldVectorIndexSnapshots(
    cutoffTimestamp: number,
    connectionId?: string,
  ): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');

    if (connectionId) {
      return chunkedPostgresDelete(
        this.pool,
        'vector_index_snapshots',
        'timestamp < $1 AND connection_id = $2',
        [cutoffTimestamp, connectionId],
      );
    }

    return chunkedPostgresDelete(this.pool, 'vector_index_snapshots', 'timestamp < $1', [
      cutoffTimestamp,
    ]);
  }

  // CVE Inspection Methods
  private stripNulCharacters(text: string): string {
    return text.split('\u0000').join('');
  }

  private sanitizeNulBytes<T>(value: T): T {
    if (typeof value === 'string') {
      return this.stripNulCharacters(value) as unknown as T;
    }

    if (
      value !== null &&
      typeof value === 'object' &&
      typeof (value as { toJSON?: unknown }).toJSON === 'function'
    ) {
      const serialized = (value as unknown as { toJSON: () => unknown }).toJSON();
      return this.sanitizeNulBytes(serialized) as unknown as T;
    }

    if (Array.isArray(value)) {
      return value.map((entry) => this.sanitizeNulBytes(entry)) as unknown as T;
    }

    if (value !== null && typeof value === 'object') {
      const sanitized: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        sanitized[this.stripNulCharacters(key)] = this.sanitizeNulBytes(entry);
      }
      return sanitized as unknown as T;
    }

    return value;
  }

  async saveCveDataset(dataset: StoredCveDataset): Promise<void> {
    if (!this.pool) throw new Error('Database not initialized');

    await this.pool.query(
      `INSERT INTO cve_advisories (id, dataset_version, refreshed_at, advisories, snapshots)
       VALUES (1, $1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET
         dataset_version = EXCLUDED.dataset_version,
         refreshed_at = EXCLUDED.refreshed_at,
         advisories = EXCLUDED.advisories,
         snapshots = EXCLUDED.snapshots`,
      [
        this.stripNulCharacters(dataset.datasetVersion),
        dataset.refreshedAt,
        JSON.stringify(this.sanitizeNulBytes(dataset.advisories)),
        JSON.stringify(this.sanitizeNulBytes(encodeCveSnapshots(dataset.snapshots))),
      ],
    );
  }

  async getCveDataset(): Promise<StoredCveDataset | null> {
    if (!this.pool) throw new Error('Database not initialized');

    const result = await this.pool.query(
      `SELECT dataset_version, refreshed_at, advisories, snapshots
       FROM cve_advisories
       WHERE id = 1`,
    );
    const row = result.rows[0] as
      | { dataset_version: string; refreshed_at: string; advisories: unknown; snapshots: unknown }
      | undefined;

    if (!row) {
      return null;
    }

    return readCveDataset({
      datasetVersion: row.dataset_version,
      refreshedAt: Number(row.refreshed_at),
      advisories: row.advisories,
      snapshots: row.snapshots,
    });
  }

  async saveCveScanResult(result: CveScanResult): Promise<void> {
    if (!this.pool) throw new Error('Database not initialized');

    const connectionId = this.stripNulCharacters(result.connectionId);

    await this.pool.query(
      `INSERT INTO cve_scan_results
         (id, connection_id, fingerprint, dataset_version, scanned_at, last_checked_at, result)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        randomUUID(),
        connectionId,
        this.stripNulCharacters(result.fingerprint),
        this.stripNulCharacters(result.datasetVersion),
        result.scannedAt,
        result.lastCheckedAt,
        JSON.stringify(this.sanitizeNulBytes(result)),
      ],
    );

    await this.pool.query(
      `DELETE FROM cve_scan_results
       WHERE connection_id = $1
         AND id NOT IN (
           SELECT id FROM cve_scan_results WHERE connection_id = $2
           ORDER BY scanned_at DESC, seq DESC LIMIT 1
         )`,
      [connectionId, connectionId],
    );
  }

  async getCveScanResult(connectionId: string): Promise<CveScanResult | null> {
    if (!this.pool) throw new Error('Database not initialized');

    const result = await this.pool.query(
      `SELECT result FROM cve_scan_results
       WHERE connection_id = $1
       ORDER BY scanned_at DESC, seq DESC LIMIT 1`,
      [this.stripNulCharacters(connectionId)],
    );
    const row = result.rows[0] as { result: unknown } | undefined;

    if (!row) {
      return null;
    }

    return readCveScanResult(row.result);
  }

  async deleteCveScanResult(connectionId: string): Promise<void> {
    if (!this.pool) throw new Error('Database not initialized');

    await this.pool.query('DELETE FROM cve_scan_results WHERE connection_id = $1', [
      this.stripNulCharacters(connectionId),
    ]);
  }

  // Connection Management Methods
  async saveConnection(config: DatabaseConnectionConfig): Promise<void> {
    if (!this.pool) throw new Error('Database not initialized');

    await this.pool.query(
      `
      INSERT INTO connections (id, name, host, port, username, password, password_encrypted, node_username, node_password, node_password_encrypted, db_index, tls, tls_config, auth_mode, ssh_tunnel, connection_type, auto_register_nodes, membership, node_availability_zones, managed_by, memory_limit_bytes, is_default, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24)
      ON CONFLICT(id) DO UPDATE SET
        name = EXCLUDED.name,
        host = EXCLUDED.host,
        port = EXCLUDED.port,
        username = EXCLUDED.username,
        password = EXCLUDED.password,
        password_encrypted = EXCLUDED.password_encrypted,
        node_username = EXCLUDED.node_username,
        node_password = EXCLUDED.node_password,
        node_password_encrypted = EXCLUDED.node_password_encrypted,
        db_index = EXCLUDED.db_index,
        tls = EXCLUDED.tls,
        tls_config = EXCLUDED.tls_config,
        auth_mode = EXCLUDED.auth_mode,
        ssh_tunnel = EXCLUDED.ssh_tunnel,
        connection_type = EXCLUDED.connection_type,
        auto_register_nodes = EXCLUDED.auto_register_nodes,
        membership = EXCLUDED.membership,
        node_availability_zones = EXCLUDED.node_availability_zones,
        managed_by = EXCLUDED.managed_by,
        memory_limit_bytes = EXCLUDED.memory_limit_bytes,
        is_default = EXCLUDED.is_default,
        updated_at = EXCLUDED.updated_at
    `,
      [
        config.id,
        config.name,
        config.host,
        config.port,
        config.username || null,
        config.password || null,
        config.passwordEncrypted || false,
        config.nodeUsername ?? null,
        // '' (no password) is kept apart from unset (falls back to the seed's).
        config.nodePassword ?? null,
        config.nodePassword ? config.nodePasswordEncrypted === true : null,
        config.dbIndex || 0,
        config.tls || false,
        config.tlsConfig ? JSON.stringify(config.tlsConfig) : null,
        config.authMode ?? null,
        config.sshTunnel ? JSON.stringify(config.sshTunnel) : null,
        config.connectionType ?? null,
        config.autoRegisterNodes ?? null,
        config.membership ? JSON.stringify(config.membership) : null,
        config.nodeAvailabilityZones ? JSON.stringify(config.nodeAvailabilityZones) : null,
        config.managedBy ? JSON.stringify(config.managedBy) : null,
        config.memoryLimitBytes ?? null,
        config.isDefault || false,
        config.createdAt,
        config.updatedAt || null,
      ],
    );
  }

  async getConnections(): Promise<DatabaseConnectionConfig[]> {
    if (!this.pool) throw new Error('Database not initialized');

    const result = await this.pool.query('SELECT * FROM connections ORDER BY created_at ASC');

    return result.rows.map((row) => ({
      id: row.id,
      name: row.name,
      host: row.host,
      port: row.port,
      username: row.username || undefined,
      password: row.password || undefined,
      passwordEncrypted: row.password_encrypted || false,
      nodeUsername: row.node_username ?? undefined,
      nodePassword: row.node_password ?? undefined,
      nodePasswordEncrypted: row.node_password_encrypted === true ? true : undefined,
      dbIndex: row.db_index,
      tls: row.tls,
      tlsConfig: parseTlsConfig(row.tls_config),
      authMode: row.auth_mode === 'certificate' ? 'certificate' : undefined,
      sshTunnel: parseSshTunnel(row.ssh_tunnel),
      connectionType: row.connection_type === 'external' ? 'external' : 'direct',
      autoRegisterNodes:
        row.auto_register_nodes === null || row.auto_register_nodes === undefined
          ? undefined
          : row.auto_register_nodes,
      membership: parseMembership(row.membership),
      nodeAvailabilityZones: parseNodeAvailabilityZones(row.node_availability_zones),
      managedBy: parseManagedBy(row.managed_by),
      // BIGINT comes back as text.
      memoryLimitBytes: normalizeMemoryLimitBytes(row.memory_limit_bytes) ?? undefined,
      isDefault: row.is_default,
      createdAt: Number(row.created_at),
      updatedAt: row.updated_at ? Number(row.updated_at) : undefined,
    }));
  }

  async getConnection(id: string): Promise<DatabaseConnectionConfig | null> {
    if (!this.pool) throw new Error('Database not initialized');

    const result = await this.pool.query('SELECT * FROM connections WHERE id = $1', [id]);
    if (result.rows.length === 0) return null;

    const row = result.rows[0];
    return {
      id: row.id,
      name: row.name,
      host: row.host,
      port: row.port,
      username: row.username || undefined,
      password: row.password || undefined,
      passwordEncrypted: row.password_encrypted || false,
      nodeUsername: row.node_username ?? undefined,
      nodePassword: row.node_password ?? undefined,
      nodePasswordEncrypted: row.node_password_encrypted === true ? true : undefined,
      dbIndex: row.db_index,
      tls: row.tls,
      tlsConfig: parseTlsConfig(row.tls_config),
      authMode: row.auth_mode === 'certificate' ? 'certificate' : undefined,
      sshTunnel: parseSshTunnel(row.ssh_tunnel),
      connectionType: row.connection_type === 'external' ? 'external' : 'direct',
      autoRegisterNodes:
        row.auto_register_nodes === null || row.auto_register_nodes === undefined
          ? undefined
          : row.auto_register_nodes,
      membership: parseMembership(row.membership),
      nodeAvailabilityZones: parseNodeAvailabilityZones(row.node_availability_zones),
      managedBy: parseManagedBy(row.managed_by),
      // BIGINT comes back as text.
      memoryLimitBytes: normalizeMemoryLimitBytes(row.memory_limit_bytes) ?? undefined,
      isDefault: row.is_default,
      createdAt: Number(row.created_at),
      updatedAt: row.updated_at ? Number(row.updated_at) : undefined,
    };
  }

  async deleteConnection(id: string): Promise<void> {
    if (!this.pool) throw new Error('Database not initialized');
    await this.pool.query('DELETE FROM connections WHERE id = $1', [id]);
    await this.pool.query('DELETE FROM placement_policies WHERE connection_id = $1', [id]);
    await this.inTransaction(async (client) => {
      await client.query(
        'DELETE FROM placement_locks WHERE action_id IN (SELECT id FROM actions WHERE connection_id = $1)',
        [id],
      );
      await client.query('DELETE FROM actions WHERE connection_id = $1', [id]);
      await client.query('DELETE FROM action_modes WHERE connection_id = $1', [id]);
      await client.query('DELETE FROM action_ignores WHERE connection_id = $1', [id]);
    });
  }

  async updateConnection(id: string, updates: Partial<DatabaseConnectionConfig>): Promise<void> {
    if (!this.pool) throw new Error('Database not initialized');

    const setClauses: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;

    if (updates.name !== undefined) {
      setClauses.push(`name = $${paramIndex++}`);
      params.push(updates.name);
    }
    if (updates.host !== undefined) {
      setClauses.push(`host = $${paramIndex++}`);
      params.push(updates.host);
    }
    if (updates.port !== undefined) {
      setClauses.push(`port = $${paramIndex++}`);
      params.push(updates.port);
    }
    if (updates.username !== undefined) {
      setClauses.push(`username = $${paramIndex++}`);
      params.push(updates.username);
    }
    if (updates.password !== undefined) {
      setClauses.push(`password = $${paramIndex++}`);
      params.push(updates.password);
    }
    if (updates.dbIndex !== undefined) {
      setClauses.push(`db_index = $${paramIndex++}`);
      params.push(updates.dbIndex);
    }
    if (updates.tls !== undefined) {
      setClauses.push(`tls = $${paramIndex++}`);
      params.push(updates.tls);
    }
    if (updates.isDefault !== undefined) {
      setClauses.push(`is_default = $${paramIndex++}`);
      params.push(updates.isDefault);
    }
    if ('autoRegisterNodes' in updates) {
      setClauses.push(`auto_register_nodes = $${paramIndex++}`);
      params.push(updates.autoRegisterNodes ?? null);
    }
    if ('membership' in updates) {
      setClauses.push(`membership = $${paramIndex++}`);
      params.push(updates.membership ? JSON.stringify(updates.membership) : null);
    }
    if ('nodeAvailabilityZones' in updates) {
      setClauses.push(`node_availability_zones = $${paramIndex++}`);
      params.push(updates.nodeAvailabilityZones ? JSON.stringify(updates.nodeAvailabilityZones) : null);
    }
    if ('managedBy' in updates) {
      setClauses.push(`managed_by = $${paramIndex++}`);
      params.push(updates.managedBy ? JSON.stringify(updates.managedBy) : null);
    }
    if ('memoryLimitBytes' in updates) {
      setClauses.push(`memory_limit_bytes = $${paramIndex++}`);
      params.push(updates.memoryLimitBytes ?? null);
    }

    if (setClauses.length === 0) return;

    setClauses.push(`updated_at = $${paramIndex++}`);
    params.push(Date.now());
    params.push(id);

    await this.pool.query(
      `UPDATE connections SET ${setClauses.join(', ')} WHERE id = $${paramIndex}`,
      params,
    );
  }

  // Agent Token Methods

  async saveAgentToken(token: AgentToken): Promise<void> {
    if (!this.pool) throw new Error('Database not initialized');
    await this.pool.query(
      `INSERT INTO agent_tokens (id, name, type, token_hash, created_at, expires_at, revoked_at, last_used_at, user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         type = EXCLUDED.type,
         token_hash = EXCLUDED.token_hash,
         expires_at = EXCLUDED.expires_at,
         revoked_at = EXCLUDED.revoked_at,
         last_used_at = EXCLUDED.last_used_at,
         user_id = EXCLUDED.user_id`,
      [
        token.id,
        token.name,
        token.type,
        token.tokenHash,
        token.createdAt,
        token.expiresAt,
        token.revokedAt,
        token.lastUsedAt,
        token.userId,
      ],
    );
  }

  async getAgentTokens(type?: TokenType): Promise<AgentToken[]> {
    if (!this.pool) throw new Error('Database not initialized');
    const columns =
      'id, name, type, token_hash, created_at, expires_at, revoked_at, last_used_at, user_id';
    if (type === undefined) {
      const result = await this.pool.query(
        `SELECT ${columns} FROM agent_tokens ORDER BY created_at DESC`,
      );
      return (result.rows as AgentTokenPgRow[]).map(toAgentToken);
    }
    const result = await this.pool.query(
      `SELECT ${columns} FROM agent_tokens WHERE type = $1 ORDER BY created_at DESC`,
      [type],
    );
    return (result.rows as AgentTokenPgRow[]).map(toAgentToken);
  }

  async getAgentTokenByHash(hash: string): Promise<AgentToken | null> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      `SELECT id, name, type, token_hash, created_at, expires_at, revoked_at, last_used_at, user_id
       FROM agent_tokens WHERE token_hash = $1`,
      [hash],
    );
    const rows = result.rows as AgentTokenPgRow[];
    if (rows.length === 0) {
      return null;
    }
    return toAgentToken(rows[0]);
  }

  async revokeAgentToken(id: string): Promise<void> {
    if (!this.pool) throw new Error('Database not initialized');
    await this.pool.query(`UPDATE agent_tokens SET revoked_at = $1 WHERE id = $2`, [
      Date.now(),
      id,
    ]);
  }

  async updateAgentTokenLastUsed(id: string): Promise<void> {
    if (!this.pool) throw new Error('Database not initialized');
    await this.pool.query(`UPDATE agent_tokens SET last_used_at = $1 WHERE id = $2`, [
      Date.now(),
      id,
    ]);
  }

  // Metric Forecasting Settings

  private mapMetricForecastRow(row: any): MetricForecastSettings {
    return {
      connectionId: row.connection_id,
      metricKind: row.metric_kind as MetricKind,
      enabled: row.enabled,
      ceiling: row.ceiling ?? null,
      rollingWindowMs: row.rolling_window_ms,
      alertThresholdMs: row.alert_threshold_ms,
      updatedAt: Number(row.updated_at),
    };
  }

  async getMetricForecastSettings(
    connectionId: string,
    metricKind: MetricKind,
  ): Promise<MetricForecastSettings | null> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      'SELECT * FROM metric_forecast_settings WHERE connection_id = $1 AND metric_kind = $2',
      [connectionId, metricKind],
    );
    if (result.rows.length === 0) return null;
    return this.mapMetricForecastRow(result.rows[0]);
  }

  async saveMetricForecastSettings(
    settings: MetricForecastSettings,
  ): Promise<MetricForecastSettings> {
    if (!this.pool) throw new Error('Database not initialized');
    await this.pool.query(
      `
      INSERT INTO metric_forecast_settings
        (connection_id, metric_kind, enabled, ceiling, rolling_window_ms, alert_threshold_ms, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT(connection_id, metric_kind) DO UPDATE SET
        enabled = EXCLUDED.enabled,
        ceiling = EXCLUDED.ceiling,
        rolling_window_ms = EXCLUDED.rolling_window_ms,
        alert_threshold_ms = EXCLUDED.alert_threshold_ms,
        updated_at = EXCLUDED.updated_at
    `,
      [
        settings.connectionId,
        settings.metricKind,
        settings.enabled,
        settings.ceiling,
        settings.rollingWindowMs,
        settings.alertThresholdMs,
        settings.updatedAt,
      ],
    );
    return { ...settings };
  }

  async deleteMetricForecastSettings(
    connectionId: string,
    metricKind: MetricKind,
  ): Promise<boolean> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      'DELETE FROM metric_forecast_settings WHERE connection_id = $1 AND metric_kind = $2',
      [connectionId, metricKind],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async getActiveMetricForecastSettings(): Promise<MetricForecastSettings[]> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      'SELECT * FROM metric_forecast_settings WHERE enabled = true',
    );
    return result.rows.map((row: any) => this.mapMetricForecastRow(row));
  }

  private mapCacheProposalRow(row: CacheProposalRow): StoredCacheProposal {
    return StoredCacheProposalSchema.parse(row);
  }

  private mapCacheProposalAuditRow(row: CacheProposalAuditRow): StoredCacheProposalAudit {
    return StoredCacheProposalAuditSchema.parse(row);
  }

  async createCacheProposal(input: CreateCacheProposalInput): Promise<StoredCacheProposal> {
    if (!this.pool) throw new Error('Database not initialized');
    const proposedAt = input.proposed_at ?? Date.now();
    const expiresAt = input.expires_at ?? proposedAt + PROPOSAL_DEFAULT_EXPIRY_MS;
    const result = await this.pool.query(
      `INSERT INTO cache_proposals (
        id, connection_id, cache_name, cache_type, proposal_type,
        proposal_payload, reasoning, status, proposed_by, proposed_at, expires_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9, $10)
      RETURNING *`,
      [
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
      ],
    );
    return this.mapCacheProposalRow(result.rows[0]);
  }

  async getCacheProposal(id: string): Promise<StoredCacheProposal | null> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query('SELECT * FROM cache_proposals WHERE id = $1', [id]);
    if (result.rows.length === 0) {
      return null;
    }
    return this.mapCacheProposalRow(result.rows[0]);
  }

  async listCacheProposals(options: ListCacheProposalsOptions): Promise<StoredCacheProposal[]> {
    if (!this.pool) throw new Error('Database not initialized');
    if (Array.isArray(options.status) && options.status.length === 0) {
      return [];
    }
    const conditions: string[] = ['connection_id = $1'];
    const params: unknown[] = [options.connection_id];
    let idx = 2;

    if (options.status !== undefined) {
      const statuses = Array.isArray(options.status) ? options.status : [options.status];
      const placeholders = statuses.map(() => `$${idx++}`).join(', ');
      conditions.push(`status IN (${placeholders})`);
      params.push(...statuses);
    }
    if (options.cache_name) {
      conditions.push(`cache_name = $${idx++}`);
      params.push(options.cache_name);
    }
    if (options.cache_type) {
      conditions.push(`cache_type = $${idx++}`);
      params.push(options.cache_type);
    }
    if (options.proposal_type) {
      conditions.push(`proposal_type = $${idx++}`);
      params.push(options.proposal_type);
    }

    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;
    const limitIdx = idx;
    const offsetIdx = idx + 1;
    const query = `
      SELECT * FROM cache_proposals
      WHERE ${conditions.join(' AND ')}
      ORDER BY proposed_at DESC
      LIMIT $${limitIdx} OFFSET $${offsetIdx}
    `;
    params.push(limit, offset);

    const result = await this.pool.query(query, params);
    return result.rows.map((row: CacheProposalRow) => this.mapCacheProposalRow(row));
  }

  async updateCacheProposalStatus(
    input: UpdateProposalStatusInput,
  ): Promise<StoredCacheProposal | null> {
    if (!this.pool) throw new Error('Database not initialized');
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
    const sets: string[] = ['status = $2'];
    const params: unknown[] = [input.id, input.status];
    let nextPlaceholder = 3;
    const whereClauses: string[] = ['id = $1'];

    if (input.expected_status !== undefined) {
      const expected = Array.isArray(input.expected_status)
        ? input.expected_status
        : [input.expected_status];
      if (expected.length === 0) {
        return null;
      }
      const placeholders = expected.map(() => `$${nextPlaceholder++}`).join(', ');
      whereClauses.push(`status IN (${placeholders})`);
      params.push(...expected);
    }

    const pushSet = (column: string, value: unknown): void => {
      sets.push(`${column} = $${nextPlaceholder}`);
      params.push(value);
      nextPlaceholder += 1;
    };

    if (input.reviewed_by !== undefined) {
      pushSet('reviewed_by', input.reviewed_by);
    }
    if (input.reviewed_at !== undefined) {
      pushSet('reviewed_at', input.reviewed_at);
    }
    if (input.applied_at !== undefined) {
      pushSet('applied_at', input.applied_at);
    }
    if (input.applied_result !== undefined) {
      pushSet(
        'applied_result',
        input.applied_result === null ? null : JSON.stringify(input.applied_result),
      );
    }
    if (input.proposal_payload !== undefined) {
      pushSet('proposal_payload', JSON.stringify(input.proposal_payload));
    }

    const result = await this.pool.query(
      `UPDATE cache_proposals SET ${sets.join(', ')} WHERE ${whereClauses.join(' AND ')} RETURNING *`,
      params,
    );
    if (result.rows.length === 0) {
      return null;
    }
    return this.mapCacheProposalRow(result.rows[0]);
  }

  async expireCacheProposalsBefore(now: number): Promise<StoredCacheProposal[]> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      `UPDATE cache_proposals
       SET status = 'expired'
       WHERE status = 'pending' AND expires_at <= $1
       RETURNING *`,
      [now],
    );
    return result.rows.map((row: CacheProposalRow) => this.mapCacheProposalRow(row));
  }

  async appendCacheProposalAudit(
    input: AppendProposalAuditInput,
  ): Promise<StoredCacheProposalAudit> {
    if (!this.pool) throw new Error('Database not initialized');
    const eventAt = input.event_at ?? Date.now();
    const result = await this.pool.query(
      `INSERT INTO cache_proposal_audit (
        id, proposal_id, event_type, event_payload, event_at, actor, actor_source
      ) VALUES ($1, $2, $3, $4, $5, $6, $7)
      RETURNING *`,
      [
        input.id,
        input.proposal_id,
        input.event_type,
        input.event_payload == null ? null : JSON.stringify(input.event_payload),
        eventAt,
        input.actor ?? null,
        input.actor_source,
      ],
    );
    return this.mapCacheProposalAuditRow(result.rows[0]);
  }

  async getCacheProposalAudit(proposalId: string): Promise<StoredCacheProposalAudit[]> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      'SELECT * FROM cache_proposal_audit WHERE proposal_id = $1 ORDER BY event_at ASC',
      [proposalId],
    );
    return result.rows.map((row: CacheProposalAuditRow) => this.mapCacheProposalAuditRow(row));
  }

  private mapMemoryProposalRow(row: MemoryProposalRow): StoredMemoryProposal {
    return StoredMemoryProposalSchema.parse(row);
  }

  private mapMemoryProposalAuditRow(row: MemoryProposalAuditRow): StoredMemoryProposalAudit {
    return StoredMemoryProposalAuditSchema.parse(row);
  }

  async createMemoryProposal(input: CreateMemoryProposalInput): Promise<StoredMemoryProposal> {
    if (!this.pool) throw new Error('Database not initialized');
    const proposedAt = input.proposed_at ?? Date.now();
    const expiresAt = input.expires_at ?? proposedAt + MEMORY_PROPOSAL_DEFAULT_EXPIRY_MS;
    const result = await this.pool.query(
      `INSERT INTO memory_proposals (
        id, connection_id, store_name, proposal_type,
        proposal_payload, reasoning, status, proposed_by, proposed_at, expires_at,
        target_discriminator
      ) VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, $8, $9, $10)
      RETURNING *`,
      [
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
      ],
    );
    return this.mapMemoryProposalRow(result.rows[0]);
  }

  async getMemoryProposal(id: string): Promise<StoredMemoryProposal | null> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query('SELECT * FROM memory_proposals WHERE id = $1', [id]);
    if (result.rows.length === 0) {
      return null;
    }
    return this.mapMemoryProposalRow(result.rows[0]);
  }

  async listMemoryProposals(options: ListMemoryProposalsOptions): Promise<StoredMemoryProposal[]> {
    if (!this.pool) throw new Error('Database not initialized');
    if (Array.isArray(options.status) && options.status.length === 0) {
      return [];
    }
    const conditions: string[] = ['connection_id = $1'];
    const params: unknown[] = [options.connection_id];
    let idx = 2;

    if (options.status !== undefined) {
      const statuses = Array.isArray(options.status) ? options.status : [options.status];
      const placeholders = statuses.map(() => `$${idx++}`).join(', ');
      conditions.push(`status IN (${placeholders})`);
      params.push(...statuses);
    }
    if (options.store_name) {
      conditions.push(`store_name = $${idx++}`);
      params.push(options.store_name);
    }

    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;
    const limitIdx = idx;
    const offsetIdx = idx + 1;
    const query = `
      SELECT * FROM memory_proposals
      WHERE ${conditions.join(' AND ')}
      ORDER BY proposed_at DESC
      LIMIT $${limitIdx} OFFSET $${offsetIdx}
    `;
    params.push(limit, offset);

    const result = await this.pool.query(query, params);
    return result.rows.map((row: MemoryProposalRow) => this.mapMemoryProposalRow(row));
  }

  async updateMemoryProposalStatus(
    input: UpdateMemoryProposalStatusInput,
  ): Promise<StoredMemoryProposal | null> {
    if (!this.pool) throw new Error('Database not initialized');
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
    const sets: string[] = ['status = $2'];
    const params: unknown[] = [input.id, input.status];
    let nextPlaceholder = 3;
    const whereClauses: string[] = ['id = $1'];

    if (input.expected_status !== undefined) {
      const expected = Array.isArray(input.expected_status)
        ? input.expected_status
        : [input.expected_status];
      if (expected.length === 0) {
        return null;
      }
      const placeholders = expected.map(() => `$${nextPlaceholder++}`).join(', ');
      whereClauses.push(`status IN (${placeholders})`);
      params.push(...expected);
    }

    const pushSet = (column: string, value: unknown): void => {
      sets.push(`${column} = $${nextPlaceholder}`);
      params.push(value);
      nextPlaceholder += 1;
    };

    if (input.reviewed_by !== undefined) {
      pushSet('reviewed_by', input.reviewed_by);
    }
    if (input.reviewed_at !== undefined) {
      pushSet('reviewed_at', input.reviewed_at);
    }
    if (input.applied_at !== undefined) {
      pushSet('applied_at', input.applied_at);
    }
    if (input.applying_at !== undefined) {
      pushSet('applying_at', input.applying_at);
    }
    if (input.applied_result !== undefined) {
      pushSet(
        'applied_result',
        input.applied_result === null ? null : JSON.stringify(input.applied_result),
      );
    }
    if (input.proposal_payload !== undefined) {
      pushSet('proposal_payload', JSON.stringify(input.proposal_payload));
    }

    const result = await this.pool.query(
      `UPDATE memory_proposals SET ${sets.join(', ')} WHERE ${whereClauses.join(' AND ')} RETURNING *`,
      params,
    );
    if (result.rows.length === 0) {
      return null;
    }
    return this.mapMemoryProposalRow(result.rows[0]);
  }

  async appendMemoryProposalAudit(
    input: AppendMemoryProposalAuditInput,
  ): Promise<StoredMemoryProposalAudit> {
    if (!this.pool) throw new Error('Database not initialized');
    const eventAt = input.event_at ?? Date.now();
    const result = await this.pool.query(
      `INSERT INTO memory_proposal_audit (
        id, proposal_id, event_type, event_payload, event_at, actor, actor_source
      ) VALUES ($1, $2, $3, $4, $5, $6, $7)
      RETURNING *`,
      [
        input.id,
        input.proposal_id,
        input.event_type,
        input.event_payload == null ? null : JSON.stringify(input.event_payload),
        eventAt,
        input.actor ?? null,
        input.actor_source,
      ],
    );
    return this.mapMemoryProposalAuditRow(result.rows[0]);
  }

  async getMemoryProposalAudit(proposalId: string): Promise<StoredMemoryProposalAudit[]> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      'SELECT * FROM memory_proposal_audit WHERE proposal_id = $1 ORDER BY event_at ASC',
      [proposalId],
    );
    return result.rows.map((row: MemoryProposalAuditRow) => this.mapMemoryProposalAuditRow(row));
  }

  async expireMemoryProposalsBefore(now: number): Promise<StoredMemoryProposal[]> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      `UPDATE memory_proposals
       SET status = 'expired'
       WHERE status = 'pending' AND expires_at <= $1
       RETURNING *`,
      [now],
    );
    return result.rows.map((row: MemoryProposalRow) => this.mapMemoryProposalRow(row));
  }

  async failStaleApplyingMemoryProposalsBefore(cutoff: number): Promise<StoredMemoryProposal[]> {
    if (!this.pool) throw new Error('Database not initialized');
    // `failed` rather than a new status: it already exists everywhere and is
    // honest — the apply did not complete. The result says partial deletion is
    // unknown, because a crash inside dispatch may have removed memories and
    // claiming a clean rollback would be a lie.
    const result = await this.pool.query(
      `UPDATE memory_proposals
       SET status = 'failed', applied_at = $1, applied_result = $2
       WHERE status = 'applying' AND applying_at IS NOT NULL AND applying_at <= $3
       RETURNING *`,
      [
        Date.now(),
        JSON.stringify({
          success: false,
          error: 'apply presumed dead',
          details: { reason: 'stale_apply', partial: 'unknown' },
        }),
        cutoff,
      ],
    );
    return result.rows.map((row: MemoryProposalRow) => this.mapMemoryProposalRow(row));
  }

  async countPendingMemoryProposalsByTarget(input: {
    connection_id: string;
    store_name: string;
    target_discriminator: string;
  }): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query(
      `SELECT COUNT(*)::int AS count FROM memory_proposals
       WHERE connection_id = $1 AND store_name = $2 AND target_discriminator = $3
         AND status = 'pending'`,
      [input.connection_id, input.store_name, input.target_discriminator],
    );
    return result.rows[0]?.count ?? 0;
  }

  async saveCaptureSession(session: StoredCaptureSession, connectionId: string): Promise<string> {
    if (!this.pool) throw new Error('Database not initialized');

    await this.pool.query(
      `INSERT INTO capture_sessions (
        id, connection_id, status, source, trigger_id, schedule_id, requested_by,
        started_at, ended_at, duration_ms, byte_count, line_count, byte_cap, line_cap,
        termination_reason, target_node, node_segments, counter_snapshots
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
      [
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
      ],
    );

    return session.id;
  }

  async getCaptureSession(id: string): Promise<StoredCaptureSession | null> {
    if (!this.pool) throw new Error('Database not initialized');

    const result = await this.pool.query('SELECT * FROM capture_sessions WHERE id = $1', [id]);

    return result.rows.length > 0 ? this.mapCaptureSessionRow(result.rows[0]) : null;
  }

  async getCaptureSessions(
    options: CaptureSessionQueryOptions = {},
  ): Promise<StoredCaptureSession[]> {
    if (!this.pool) throw new Error('Database not initialized');

    const where: string[] = [];
    const params: unknown[] = [];
    let p = 1;

    if (options.connectionId) {
      where.push(`connection_id = $${p++}`);
      params.push(options.connectionId);
    }
    if (options.status) {
      where.push(`status = $${p++}`);
      params.push(options.status);
    }
    if (options.source) {
      where.push(`source = $${p++}`);
      params.push(options.source);
    }
    if (options.startedAfter !== undefined) {
      where.push(`started_at >= $${p++}`);
      params.push(options.startedAfter);
    }
    if (options.startedBefore !== undefined) {
      where.push(`started_at <= $${p++}`);
      params.push(options.startedBefore);
    }

    const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;

    const result = await this.pool.query(
      `SELECT * FROM capture_sessions ${whereClause} ORDER BY started_at DESC LIMIT $${p} OFFSET $${p + 1}`,
      [...params, limit, offset],
    );

    return result.rows.map((row) => this.mapCaptureSessionRow(row));
  }

  private mapCaptureSessionRow(row: Record<string, unknown>): StoredCaptureSession {
    const toNumber = (v: unknown): number =>
      typeof v === 'string' ? parseInt(v, 10) : (v as number);
    const toOptionalNumber = (v: unknown): number | undefined => {
      if (v === null || v === undefined) return undefined;
      return toNumber(v);
    };
    return {
      id: row.id as string,
      connectionId: row.connection_id as string,
      status: row.status as StoredCaptureSession['status'],
      source: row.source as StoredCaptureSession['source'],
      triggerId: (row.trigger_id as string | null) ?? undefined,
      scheduleId: (row.schedule_id as string | null) ?? undefined,
      requestedBy: (row.requested_by as string | null) ?? undefined,
      startedAt: toNumber(row.started_at),
      endedAt: toOptionalNumber(row.ended_at),
      durationMs: toOptionalNumber(row.duration_ms),
      byteCount: toNumber(row.byte_count),
      lineCount: toNumber(row.line_count),
      byteCap: toNumber(row.byte_cap),
      lineCap: toNumber(row.line_cap),
      terminationReason: (row.termination_reason as string | null) ?? undefined,
      targetNode: (row.target_node as string | null) ?? undefined,
      nodeSegments: normaliseNodeSegments(row.node_segments),
      counterSnapshots: decodeCounterSnapshots(row.counter_snapshots),
    };
  }

  async updateCaptureSession(
    id: string,
    patch: CaptureSessionPatch,
    options: UpdateCaptureSessionOptions = {},
  ): Promise<boolean> {
    if (!this.pool) throw new Error('Database not initialized');

    const sets: string[] = [];
    const params: unknown[] = [];
    let p = 1;
    if (patch.status !== undefined) {
      sets.push(`status = $${p++}`);
      params.push(patch.status);
    }
    if (patch.endedAt !== undefined) {
      sets.push(`ended_at = $${p++}`);
      params.push(patch.endedAt);
    }
    if (patch.durationMs !== undefined) {
      sets.push(`duration_ms = $${p++}`);
      params.push(patch.durationMs);
    }
    if (patch.byteCount !== undefined) {
      sets.push(`byte_count = $${p++}`);
      params.push(patch.byteCount);
    }
    if (patch.lineCount !== undefined) {
      sets.push(`line_count = $${p++}`);
      params.push(patch.lineCount);
    }
    if (patch.terminationReason !== undefined) {
      sets.push(`termination_reason = $${p++}`);
      params.push(patch.terminationReason);
    }
    if (patch.nodeSegments !== undefined) {
      sets.push(`node_segments = $${p++}`);
      params.push(JSON.stringify(patch.nodeSegments));
    }
    if (patch.counterSnapshots !== undefined) {
      sets.push(`counter_snapshots = $${p++}`);
      params.push(encodeCounterSnapshots(patch.counterSnapshots));
    }

    if (sets.length === 0) return false;

    params.push(id);
    let where = `id = $${p++}`;
    if (options.ifStatus !== undefined) {
      where += ` AND status = $${p++}`;
      params.push(options.ifStatus);
    }
    const result = await this.pool.query(
      `UPDATE capture_sessions SET ${sets.join(', ')} WHERE ${where}`,
      params,
    );
    return (result.rowCount ?? 0) > 0;
  }

  async saveCaptureChunk(chunk: StoredCaptureChunk): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');

    const result = await this.pool.query(
      `INSERT INTO capture_chunks (session_id, chunk_index, bytes, line_count, first_ts, last_ts, node_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        chunk.sessionId,
        chunk.chunkIndex,
        chunk.bytes,
        chunk.lineCount,
        chunk.firstTs,
        chunk.lastTs,
        chunk.nodeId ?? null,
      ],
    );
    return result.rowCount ?? 0;
  }

  async saveCaptureTrigger(trigger: StoredCaptureTrigger): Promise<string> {
    if (!this.pool) throw new Error('Database not initialized');
    await this.pool.query(
      `INSERT INTO capture_triggers
         (id, connection_id, metric_type, anomaly_type, expires_at, created_at, created_by,
          status, fired_at, fired_session_id, skip_reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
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
      ],
    );
    return trigger.id;
  }

  async updateCaptureTrigger(
    id: string,
    patch: CaptureTriggerPatch,
    fromStatuses?: readonly CaptureTriggerStatus[],
  ): Promise<boolean> {
    if (!this.pool) throw new Error('Database not initialized');
    const sets: string[] = [];
    const params: unknown[] = [];
    let p = 1;
    if (patch.status !== undefined) {
      sets.push(`status = $${p++}`);
      params.push(patch.status);
    }
    if (patch.firedAt !== undefined) {
      sets.push(`fired_at = $${p++}`);
      params.push(patch.firedAt);
    }
    if (patch.firedSessionId !== undefined) {
      sets.push(`fired_session_id = $${p++}`);
      params.push(patch.firedSessionId);
    }
    if (patch.skipReason !== undefined) {
      sets.push(`skip_reason = $${p++}`);
      params.push(patch.skipReason);
    }
    if (sets.length === 0) return false;
    params.push(id);
    let where = `id = $${p++}`;
    if (fromStatuses) {
      where += ` AND status = ANY($${p}::text[])`;
      params.push([...fromStatuses]);
    }
    const result = await this.pool.query(
      `UPDATE capture_triggers SET ${sets.join(', ')} WHERE ${where}`,
      params,
    );
    return (result.rowCount ?? 0) > 0;
  }

  async getCaptureTrigger(id: string): Promise<StoredCaptureTrigger | null> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query('SELECT * FROM capture_triggers WHERE id = $1', [id]);
    return result.rows.length > 0 ? this.mapCaptureTriggerRow(result.rows[0]) : null;
  }

  async getCaptureTriggers(
    options: CaptureTriggerQueryOptions = {},
  ): Promise<StoredCaptureTrigger[]> {
    if (!this.pool) throw new Error('Database not initialized');
    const where: string[] = [];
    const params: unknown[] = [];
    let p = 1;
    if (options.connectionId) {
      where.push(`connection_id = $${p++}`);
      params.push(options.connectionId);
    }
    if (options.status) {
      where.push(`status = $${p++}`);
      params.push(options.status);
    }
    const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;
    const result = await this.pool.query(
      `SELECT * FROM capture_triggers ${whereClause} ORDER BY created_at DESC LIMIT $${p} OFFSET $${p + 1}`,
      [...params, limit, offset],
    );
    return result.rows.map((row) => this.mapCaptureTriggerRow(row));
  }

  private mapCaptureTriggerRow(row: Record<string, unknown>): StoredCaptureTrigger {
    const toNumber = (v: unknown): number =>
      typeof v === 'string' ? parseInt(v, 10) : (v as number);
    const toOptionalNumber = (v: unknown): number | undefined => {
      if (v === null || v === undefined) return undefined;
      return toNumber(v);
    };
    return {
      id: row.id as string,
      connectionId: row.connection_id as string,
      metricType: row.metric_type as string,
      anomalyType: row.anomaly_type as string,
      expiresAt: toNumber(row.expires_at),
      createdAt: toNumber(row.created_at),
      createdBy: (row.created_by as string | null) ?? undefined,
      status: row.status as StoredCaptureTrigger['status'],
      firedAt: toOptionalNumber(row.fired_at),
      firedSessionId: (row.fired_session_id as string | null) ?? undefined,
      skipReason: (row.skip_reason as string | null) ?? undefined,
    };
  }

  async saveScheduledCapture(schedule: StoredScheduledCapture): Promise<string> {
    if (!this.pool) throw new Error('Database not initialized');
    await this.pool.query(
      `INSERT INTO scheduled_captures
         (id, connection_id, interval_seconds, cron_expression, duration_ms, status,
          created_at, created_by, last_fired_at, last_fired_session_id, last_skip_reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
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
      ],
    );
    return schedule.id;
  }

  async updateScheduledCapture(id: string, patch: ScheduledCapturePatch): Promise<boolean> {
    if (!this.pool) throw new Error('Database not initialized');
    const sets: string[] = [];
    const params: unknown[] = [];
    let p = 1;
    if (patch.status !== undefined) {
      sets.push(`status = $${p++}`);
      params.push(patch.status);
    }
    if (patch.intervalSeconds !== undefined) {
      sets.push(`interval_seconds = $${p++}`);
      params.push(patch.intervalSeconds);
    }
    if (patch.cronExpression !== undefined) {
      sets.push(`cron_expression = $${p++}`);
      params.push(patch.cronExpression);
    }
    if (patch.durationMs !== undefined) {
      sets.push(`duration_ms = $${p++}`);
      params.push(patch.durationMs);
    }
    if (patch.lastFiredAt !== undefined) {
      sets.push(`last_fired_at = $${p++}`);
      params.push(patch.lastFiredAt);
    }
    if (patch.lastFiredSessionId !== undefined) {
      sets.push(`last_fired_session_id = $${p++}`);
      params.push(patch.lastFiredSessionId);
    }
    if (patch.lastSkipReason !== undefined) {
      sets.push(`last_skip_reason = $${p++}`);
      params.push(patch.lastSkipReason);
    }
    if (sets.length === 0) {
      return false;
    }
    params.push(id);
    const result = await this.pool.query(
      `UPDATE scheduled_captures SET ${sets.join(', ')} WHERE id = $${p}`,
      params,
    );
    return (result.rowCount ?? 0) > 0;
  }

  async deleteScheduledCapture(id: string): Promise<boolean> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query('DELETE FROM scheduled_captures WHERE id = $1', [id]);
    return (result.rowCount ?? 0) > 0;
  }

  async getScheduledCapture(id: string): Promise<StoredScheduledCapture | null> {
    if (!this.pool) throw new Error('Database not initialized');
    const result = await this.pool.query('SELECT * FROM scheduled_captures WHERE id = $1', [id]);
    return result.rows.length > 0 ? this.mapScheduledCaptureRow(result.rows[0]) : null;
  }

  async getScheduledCaptures(
    options: ScheduledCaptureQueryOptions = {},
  ): Promise<StoredScheduledCapture[]> {
    if (!this.pool) throw new Error('Database not initialized');
    const where: string[] = [];
    const params: unknown[] = [];
    let p = 1;
    if (options.connectionId) {
      where.push(`connection_id = $${p++}`);
      params.push(options.connectionId);
    }
    if (options.status) {
      where.push(`status = $${p++}`);
      params.push(options.status);
    }
    const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;
    const result = await this.pool.query(
      `SELECT * FROM scheduled_captures ${whereClause} ORDER BY created_at DESC LIMIT $${p} OFFSET $${p + 1}`,
      [...params, limit, offset],
    );
    return result.rows.map((row) => this.mapScheduledCaptureRow(row));
  }

  async pruneOldCaptureSessions(cutoffTimestamp: number): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');
    return chunkedPostgresDelete(
      this.pool,
      'capture_sessions',
      "ended_at IS NOT NULL AND ended_at < $1 AND status != 'running'",
      [cutoffTimestamp],
    );
  }

  async pruneOldCaptureChunks(cutoffTimestamp: number): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');
    return chunkedPostgresDelete(this.pool, 'capture_chunks', 'last_ts < $1', [cutoffTimestamp]);
  }

  async pruneOldCaptureTriggers(cutoffTimestamp: number): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');
    return chunkedPostgresDelete(
      this.pool,
      'capture_triggers',
      "created_at < $1 AND status IN ('fired','skipped','expired','cancelled')",
      [cutoffTimestamp],
    );
  }

  async pruneOldScheduledCaptures(cutoffTimestamp: number): Promise<number> {
    if (!this.pool) throw new Error('Database not initialized');
    return chunkedPostgresDelete(
      this.pool,
      'scheduled_captures',
      "created_at < $1 AND status = 'disabled'",
      [cutoffTimestamp],
    );
  }

  private mapScheduledCaptureRow(row: Record<string, unknown>): StoredScheduledCapture {
    const toNumber = (v: unknown): number =>
      typeof v === 'string' ? parseInt(v, 10) : (v as number);
    const toOptionalNumber = (v: unknown): number | undefined => {
      if (v === null || v === undefined) return undefined;
      return toNumber(v);
    };
    return {
      id: row.id as string,
      connectionId: row.connection_id as string,
      intervalSeconds: toOptionalNumber(row.interval_seconds),
      cronExpression: (row.cron_expression as string | null) ?? undefined,
      durationMs: toNumber(row.duration_ms),
      status: row.status as StoredScheduledCapture['status'],
      createdAt: toNumber(row.created_at),
      createdBy: (row.created_by as string | null) ?? undefined,
      lastFiredAt: toOptionalNumber(row.last_fired_at),
      lastFiredSessionId: (row.last_fired_session_id as string | null) ?? undefined,
      lastSkipReason: (row.last_skip_reason as string | null) ?? undefined,
    };
  }

  async getCaptureChunks(sessionId: string): Promise<StoredCaptureChunk[]> {
    if (!this.pool) throw new Error('Database not initialized');

    const result = await this.pool.query(
      'SELECT session_id, chunk_index, bytes, line_count, first_ts, last_ts, node_id FROM capture_chunks WHERE session_id = $1 ORDER BY chunk_index ASC',
      [sessionId],
    );

    const toNumber = (v: unknown): number =>
      typeof v === 'string' ? parseInt(v, 10) : (v as number);

    return result.rows.map((row) => ({
      sessionId: row.session_id as string,
      chunkIndex: toNumber(row.chunk_index),
      bytes: Buffer.isBuffer(row.bytes) ? (row.bytes as Buffer) : Buffer.from(row.bytes),
      lineCount: toNumber(row.line_count),
      firstTs: toNumber(row.first_ts),
      lastTs: toNumber(row.last_ts),
      nodeId: (row.node_id as string | null) ?? undefined,
    }));
  }

  async getCaptureChunkStats(sessionId: string): Promise<CaptureChunkStats | null> {
    if (!this.pool) throw new Error('Database not initialized');
    // octet_length() reads the stored length, not the bytes; + COUNT(*) restores
    // the newline the writer counts for the last line of each chunk.
    const result = await this.pool.query(
      `SELECT node_id,
              MAX(last_ts) AS last_ts,
              SUM(octet_length(bytes)) + COUNT(*) AS byte_count,
              SUM(line_count) AS line_count
         FROM capture_chunks
        WHERE session_id = $1
        GROUP BY node_id`,
      [sessionId],
    );
    // BIGINT / NUMERIC come back as strings from node-postgres.
    return foldChunkStatRows(
      result.rows.map((r) => ({
        nodeId: (r.node_id as string | null) ?? null,
        lastTs: Number(r.last_ts),
        byteCount: Number(r.byte_count),
        lineCount: Number(r.line_count),
      })),
    );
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

function normaliseNodeSegments(raw: unknown): StoredCaptureSession['nodeSegments'] | undefined {
  if (raw === null || raw === undefined) return undefined;
  // pg returns JSONB as already-parsed JS values
  if (Array.isArray(raw)) return raw as StoredCaptureSession['nodeSegments'];
  if (typeof raw !== 'string') return undefined;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}


