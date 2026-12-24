export type MigrationJobStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type IncompatibilitySeverity = 'blocking' | 'warning' | 'info';

export interface Incompatibility {
  severity: IncompatibilitySeverity;
  category: string;
  title: string;
  detail: string;
  /**
   * Execution modes this issue applies to. Omitted means every mode. A
   * blocking issue only stops execution in the modes it lists.
   */
  modes?: ExecutionMode[];
  awsToolOnly?: boolean;
}

export type MigrationTargetProfile = 'elasticache_serverless';

export interface MigrationAnalysisRequest {
  sourceConnectionId: string;
  targetConnectionId?: string;
  targetProfile?: MigrationTargetProfile;
  scanSampleSize?: number; // default 10000, range 1000-50000
}

export interface DataTypeCount {
  count: number;
  sampledMemoryBytes: number;
  estimatedTotalMemoryBytes: number;
}

export interface DataTypeBreakdown {
  string: DataTypeCount;
  hash: DataTypeCount;
  list: DataTypeCount;
  set: DataTypeCount;
  zset: DataTypeCount;
  stream: DataTypeCount;
  other: DataTypeCount;
}

export interface TtlDistribution {
  noExpiry: number;
  expiresWithin1h: number;
  expiresWithin24h: number;
  expiresWithin7d: number;
  expiresAfter7d: number;
  sampledKeyCount: number;
}

export interface CommandAnalysis {
  sourceUsed: 'commandlog' | 'slowlog' | 'unavailable';
  topCommands: Array<{ command: string; count: number }>;
}

export interface MigrationAnalysisResult {
  id: string;
  status: MigrationJobStatus;
  progress: number;           // 0-100
  createdAt: number;
  completedAt?: number;
  error?: string;

  // Source metadata
  sourceConnectionId?: string;
  sourceConnectionName?: string;
  sourceDbType?: 'valkey' | 'redis';
  sourceDbVersion?: string;
  isCluster?: boolean;
  clusterMasterCount?: number;

  // Target metadata
  targetConnectionId?: string;
  targetConnectionName?: string;
  targetDbType?: 'valkey' | 'redis';
  targetDbVersion?: string;
  targetIsCluster?: boolean;
  targetProfile?: MigrationTargetProfile;

  // Key / memory overview
  totalKeys?: number;
  sampledKeys?: number;
  sampledPerNode?: number;   // scanSampleSize used
  totalMemoryBytes?: number;
  estimatedTotalMemoryBytes?: number;

  // Section results
  dataTypeBreakdown?: DataTypeBreakdown;
  hfeDetected?: boolean;
  hfeKeyCount?: number;       // estimated from sample ratio
  hfeSupported?: boolean;     // false when the source has no HFE (Valkey < 9.0, Redis < 7.4)
  hfeOversizedHashesSkipped?: number;
  ttlDistribution?: TtlDistribution;
  commandAnalysis?: CommandAnalysis;

  // Compatibility
  incompatibilities?: Incompatibility[];
  /**
   * Blocking issues that apply to at least one execution mode. Issues with
   * `modes` block only those modes; filter by the selected mode for a
   * per-mode count (as the execution safety gate does).
   */
  blockingCount?: number;
  warningCount?: number;
}

export interface StartAnalysisResponse {
  id: string;
  status: 'pending';
}

// ── Phase 2: Execution types ──

export type ExecutionJobStatus =
  | 'pending'
  | 'running'
  | 'completing'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type ExecutionMode = 'redis_shake' | 'redis_shake_sync' | 'command';

/**
 * Whether an issue blocks execution in `mode`. Used by the API safety gate and
 * the web UI so they can't disagree. Without a mode, any blocker counts.
 */
export function blocksMode(issue: Incompatibility, mode?: ExecutionMode): boolean {
  return issue.severity === 'blocking' && (!mode || !issue.modes || issue.modes.includes(mode));
}

/**
 * Options that apply only when mode === 'redis_shake_sync'.
 * Ignored for other modes.
 */
export interface SyncReaderOptions {
  /** Read from a replica instead of the primary. Default: false. */
  preferReplica?: boolean;
}

/**
 * Coarse-grained stage of a redis_shake_sync execution.
 * - 'connecting': process started, no stage signal observed yet
 * - 'rdb_syncing': RedisShake is doing the initial RDB transfer from source to target
 * - 'aof_replicating': initial RDB done; replicating incremental writes via AOF
 * - null: not applicable (non-sync modes)
 */
export type SyncStage = 'connecting' | 'rdb_syncing' | 'aof_replicating' | null;

/**
 * Options that apply to all RedisShake-based modes (redis_shake and redis_shake_sync).
 * Ignored for command mode.
 */
export interface RedisShakeOptions {
  /**
   * Source streams the RDB directly over TCP without writing it to disk first.
   * Eliminates the need for free disk space equal to the dataset size on the source.
   * Recommended for large datasets (>10 GB per shard). Default: false.
   */
  tryDiskless?: boolean;
  /**
   * Flush the target before migration starts.
   * Eliminates BUSYKEY errors when the target already contains data.
   * Default: false.
   */
  emptyDbBeforeSync?: boolean;
}

export interface MigrationExecutionRequest {
  sourceConnectionId: string;
  targetConnectionId: string;
  mode?: ExecutionMode; // default 'redis_shake'
  /** Only honoured when mode === 'redis_shake_sync'. */
  syncReaderOptions?: SyncReaderOptions;
  /** Honoured for redis_shake and redis_shake_sync modes. */
  redisShakeOptions?: RedisShakeOptions;
  /** Bypass for the safety gate; requires forceReason when true. Logged server-side. */
  force?: boolean;
  /** Justification for force:true. */
  forceReason?: string;
}

/** Safety-gate error codes for POST /migration/execution. */
export type ExecutionGateCode =
  | 'BLOCKING_INCOMPATIBILITIES'
  | 'ANALYSIS_REQUIRED'
  | 'ANALYSIS_STALE'
  | 'FORCE_REASON_REQUIRED';

export interface ExecutionGateError {
  code: ExecutionGateCode;
  detail: string;
  analysisId?: string;
  blocking?: Incompatibility[];
}

/**
 * Machine-readable classification of an execution failure. Lets the web layer key
 * its own remediation copy off the code instead of matching on the prose `error`.
 * 'UNKNOWN' covers any failure without a recognised signature.
 */
export type ExecutionFailureCode = 'BUSYKEY' | 'UNKNOWN';

export interface MigrationExecutionResult {
  id: string;
  status: ExecutionJobStatus;
  mode: ExecutionMode;
  startedAt: number;
  completedAt?: number;
  error?: string;
  /** Set when status === 'failed' and the cause was classified. */
  failureCode?: ExecutionFailureCode;
  keysTransferred?: number;
  bytesTransferred?: number;
  keysSkipped?: number;
  totalKeys?: number;
  // Rolling log buffer — last 500 lines.
  logs: string[];
  // Durable job-level notices (e.g. cross-engine function exclusion). Rendered as a
  // banner above the log pane, so they survive the log cap and the pane's autoscroll.
  notices?: string[];
  // Parsed progress 0–100, best-effort. null if unparseable.
  progress: number | null;
  /** Only populated for redis_shake_sync mode; null otherwise. */
  syncStage: SyncStage;
  replicationLag: ReplicationLagEntry[] | null;
  expectedShards: number | null;
  fullySynced: boolean;
  cutover: CutoverAttempt | null;
  cutoverAt?: number;
}

export type CutoverOutcome = 'waiting' | 'draining' | 'timed_out' | 'completed' | 'forced' | 'failed';

export interface CutoverAttempt {
  requestedAt: number;
  deadlineAt: number;
  outcome: CutoverOutcome;
  forcedLag?: ReplicationLagEntry[];
}

export interface CompleteExecutionRequest {
  force?: boolean;
  timeoutSeconds?: number;
}

export interface CompleteExecutionResponse {
  status: ExecutionJobStatus;
  cutover: CutoverAttempt;
}

export interface ReplicationLagEntry {
  shard: string;
  diff: number | null;
  stale: boolean;
}

export interface StartExecutionResponse {
  id: string;
  status: 'pending';
}

// ── Phase 3: Validation types ──

export type ValidationJobStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface KeyCountComparison {
  sourceKeys: number;
  targetKeys: number;
  discrepancy: number;          // targetKeys - sourceKeys (negative = data loss)
  discrepancyPercent: number;   // abs(discrepancy / sourceKeys) * 100
  warning?: string;             // e.g. multi-db source vs cluster target
  // Per-type estimates from Phase 1 analysis, null if analysis unavailable
  typeBreakdown?: Array<{
    type: string;
    sourceEstimate: number;
    targetEstimate: number;
  }>;
}

export type SampleKeyStatus = 'match' | 'missing' | 'type_mismatch' | 'value_mismatch';

export interface SampleKeyResult {
  key: string;
  type: string;
  status: SampleKeyStatus;
  detail?: string; // human-readable explanation for non-match
}

export interface SampleValidationResult {
  sampledKeys: number;
  matched: number;
  missing: number;
  typeMismatches: number;
  valueMismatches: number;
  // Only the non-matching keys, capped at 50 entries
  issues: SampleKeyResult[];
}

export type BaselineMetricStatus = 'normal' | 'elevated' | 'degraded' | 'unavailable';

export interface BaselineMetric {
  name: string;
  sourceBaseline: number | null;  // avg from pre-migration snapshots, null if unavailable
  targetCurrent: number | null;
  percentDelta: number | null;    // ((target - source) / source) * 100, null if unavailable
  status: BaselineMetricStatus;   // 'unavailable' if sourceBaseline is null
}

export interface BaselineComparison {
  available: boolean;
  unavailableReason?: string;   // set when available is false
  snapshotCount: number;        // how many source snapshots were used
  baselineWindowMs: number;     // time window used (e.g. last 24h before migration)
  metrics: BaselineMetric[];    // opsPerSec, usedMemory, memFragmentationRatio, cpuSys
}

export interface MigrationValidationRequest {
  sourceConnectionId: string;
  targetConnectionId: string;
  // Optional: link to the analysis that produced the source type breakdown
  analysisId?: string;
  // Optional: timestamp when migration started, used to bound the baseline window
  migrationStartedAt?: number;
}

export interface MigrationValidationResult {
  id: string;
  status: ValidationJobStatus;
  progress: number;             // 0–100
  createdAt: number;
  completedAt?: number;
  error?: string;

  sourceConnectionId?: string;
  targetConnectionId?: string;

  keyCount?: KeyCountComparison;
  sampleValidation?: SampleValidationResult;
  baseline?: BaselineComparison;

  // Overall health signal
  issueCount?: number;          // total: missing + type/value mismatches + baseline flags
  passed?: boolean;             // true if issueCount === 0 and no blocking discrepancies
}

export interface StartValidationResponse {
  id: string;
  status: 'pending';
}
