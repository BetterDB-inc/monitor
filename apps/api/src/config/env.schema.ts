import { z } from 'zod';
import { MAX_RETENTION_DAYS, parseRetentionDaysToken } from '@betterdb/shared';
import {
  clampTopN,
  DEFAULT_KEY_DETAILS_TOP_N,
  DEFAULT_KEY_PATTERNS_TOP_N,
  DEFAULT_SLOT_STATS_TOP_N,
  MAX_KEY_DETAILS_TOP_N,
  MAX_KEY_PATTERNS_TOP_N,
  MAX_SLOT_STATS_TOP_N,
} from '../prometheus/export-profile';
import { parseActivityRetentionDays } from '../activity/activity-config';
import { MEMORY_LIMIT_MAX_BYTES, MEMORY_LIMIT_MIN_BYTES } from '../connections/memory-limit';
import { isCloudModeValue } from '../common/utils/cloud-mode';
import { isNegativeEnvValue } from '../common/utils/env-bool';
import { DEFAULT_MAX_BYTE_CAP, DEFAULT_MAX_LINE_CAP } from '../monitor/capture-limits';
import { parseAllowedCidrs, parseAllowedHosts } from '../common/utils/outbound-url-guard';
import { DEFAULT_AUTH_BROKER_URL, isTrueFlag, normalizeOptionalUrl } from './env-normalize';

function optionalUrl(value: unknown): unknown {
  return normalizeOptionalUrl(value) ?? undefined;
}

// Optional string whose blank/whitespace-only values collapse to undefined
// (secrets and tokens injected by env often arrive as empty strings).
const optionalTrimmedString = z
  .string()
  .optional()
  .transform((value) => {
    const trimmed = value?.trim();

    if (trimmed === undefined || trimmed.length === 0) {
      return undefined;
    }

    return trimmed;
  });

// Top-N caps mirror the export-profile resolvers' documented behavior: an
// out-of-range value is clamped to 0..max (above the cap yields max, a negative
// yields 0), matching the runtime resolver rather than silently reverting to
// the default. Only a malformed/non-finite value falls back to def, and .catch
// keeps any residual parse failure from aborting boot.
const topNEnv = (max: number, def: number) =>
  z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.coerce
      .number()
      .transform((n) => (Number.isFinite(n) ? clampTopN(n, max) : def))
      .default(def)
      .catch(def),
  );

// Empty is unset, as a compose file passes a variable that is not set on the host.
const memoryLimitEnv = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.coerce.number().int().min(MEMORY_LIMIT_MIN_BYTES).max(MEMORY_LIMIT_MAX_BYTES).optional(),
);

type BootstrapOwnerEnv = {
  AUTH_BOOTSTRAP_EMAIL?: string;
  AUTH_BOOTSTRAP_EMAIL_FILE?: string;
  AUTH_BOOTSTRAP_PASSWORD?: string;
  AUTH_BOOTSTRAP_PASSWORD_FILE?: string;
  AUTH_BOOTSTRAP_NAME?: string;
  WORKSPACE_DISABLED: boolean;
  CLOUD_MODE?: string;
};

// The bootstrap owner is all or nothing, each secret comes from one form
// only, and it needs the self-hosted workspace that has users at all. The
// _FILE contents are read later (auth/bootstrap-owner.ts); empty means unset,
// as readEnvOrFile treats it.
function checkBootstrapOwner(data: BootstrapOwnerEnv, ctx: z.RefinementCtx): void {
  const issue = (message: string, path: string) => {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message, path: [path] });
  };
  for (const name of ['AUTH_BOOTSTRAP_EMAIL', 'AUTH_BOOTSTRAP_PASSWORD'] as const) {
    if (data[name] && data[`${name}_FILE`]) {
      issue(`Set either ${name} or ${name}_FILE, not both`, name);
    }
  }
  const hasEmail = Boolean(data.AUTH_BOOTSTRAP_EMAIL || data.AUTH_BOOTSTRAP_EMAIL_FILE);
  const hasPassword = Boolean(data.AUTH_BOOTSTRAP_PASSWORD || data.AUTH_BOOTSTRAP_PASSWORD_FILE);
  if (hasEmail === false && hasPassword === false && !data.AUTH_BOOTSTRAP_NAME) {
    return;
  }
  if (hasEmail === false || hasPassword === false) {
    issue(
      'The bootstrap owner needs both an email (AUTH_BOOTSTRAP_EMAIL or AUTH_BOOTSTRAP_EMAIL_FILE) and a password (AUTH_BOOTSTRAP_PASSWORD or AUTH_BOOTSTRAP_PASSWORD_FILE)',
      'AUTH_BOOTSTRAP_EMAIL',
    );
    return;
  }
  if (isCloudModeValue(data.CLOUD_MODE)) {
    issue(
      'AUTH_BOOTSTRAP_* cannot be used with CLOUD_MODE, where the hosted service manages users',
      'AUTH_BOOTSTRAP_EMAIL',
    );
    return;
  }
  if (data.WORKSPACE_DISABLED) {
    issue(
      'AUTH_BOOTSTRAP_* cannot be used with WORKSPACE_DISABLED=true, which turns off sign-in and users',
      'AUTH_BOOTSTRAP_EMAIL',
    );
  }
}

// A comma-separated allowlist validated with the parser the runtime uses, so a
// typo fails startup instead of becoming an empty or over-broad list.
const allowlistEnv = (parse: (raw: string) => unknown) =>
  z
    .string()
    .optional()
    .superRefine((value, ctx) => {
      try {
        parse(value ?? '');
      } catch (error) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: (error as Error).message });
      }
    });

// Monitor capture limits. Exported so the capture service and reconciler parse
// these exactly as boot validation does (e.g. `1e8` is 100000000, not 1).
export const monitorMaxByteCapSchema = z.coerce
  .number()
  .int()
  .min(1)
  .default(DEFAULT_MAX_BYTE_CAP);
export const monitorMaxLineCapSchema = z.coerce
  .number()
  .int()
  .min(1)
  .default(DEFAULT_MAX_LINE_CAP);
/**
 * Unset/blank → undefined, meaning "decide from STORAGE_TYPE" (see
 * resolveReconcileOnStartup); otherwise false for false/0/no/off, else true.
 */
export const monitorCaptureReconcileOnStartupSchema = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === '' ? undefined : !isNegativeEnvValue(v)));

/**
 * Environment variable validation schema
 * Validates all environment variables at application startup
 */
export const otelMetricsStaleAfterMsSchema = z.coerce
  .number()
  .int()
  .min(60000, {
    message:
      'OTEL_METRICS_STALE_AFTER_MS must be at least 60000 and exceed the exporter push interval (at least 2x is recommended)',
  })
  .default(300000);

/**
 * DB_AUTH_MODE: `password` (AUTH with DB_USERNAME/DB_PASSWORD) or `certificate`
 * (no AUTH; the server maps the client certificate to an ACL user). Trimmed and
 * lowercased before validation so `Certificate` or a trailing newline from a
 * secret store is accepted. Single source of truth, also used by configuration.ts.
 */
export const dbAuthModeSchema = z.preprocess(
  (value) => (typeof value === 'string' ? value.trim().toLowerCase() || undefined : value),
  z.enum(['password', 'certificate']).optional(),
);

export const envSchema = z
  .object({
    // Application
    PORT: z.coerce.number().int().min(1).max(65535).default(3001),
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),

    // Database (Valkey/Redis connection)
    DB_HOST: z.string().min(1).default('localhost'),
    DB_PORT: z.coerce.number().int().min(1).max(65535).default(6379),
    DB_USERNAME: z.string().default('default'),
    DB_PASSWORD: z.string().default(''),
    // Data-node credentials for a Sentinel DB_HOST: the primaries and replicas
    // it monitors (auto-registered children and anomaly node fan-out) log in
    // with these instead of DB_USERNAME/DB_PASSWORD. An empty DB_NODE_USERNAME
    // means no username (the `default` user, password only).
    DB_NODE_USERNAME: z.string().optional(),
    DB_NODE_PASSWORD: z.string().optional(),
    DB_TYPE: z.enum(['valkey', 'redis', 'auto']).default('auto'),
    // Connect to the monitored database over TLS (managed providers such as
    // Aiven or ElastiCache Serverless). isTrueFlag trims whitespace.
    DB_TLS: z.string().default('false').transform(isTrueFlag),
    // TLS material for the env-configured connection: a CA bundle for a private
    // PKI and a client certificate + key for mutual TLS (paths to PEM files).
    DB_TLS_CA_FILE: z.string().optional(),
    DB_TLS_CERT_FILE: z.string().optional(),
    DB_TLS_KEY_FILE: z.string().optional(),
    DB_TLS_KEY_PASSPHRASE: z.string().optional(),
    // `certificate` sends no AUTH; the server maps the client certificate to an
    // ACL user (Valkey tls-auth-clients-user). Requires DB_TLS and a cert + key.
    DB_AUTH_MODE: dbAuthModeSchema,
    // The memory limit of the DB_HOST node (its container limit), in bytes, from 1 MiB up.
    DB_MEMORY_LIMIT_BYTES: memoryLimitEnv,
    // Set by BetterDB Cloud on a tenant's app: the host of the Valkey instance it
    // provisioned and the memory limit of that instance's pod, in bytes.
    CLOUD_VALKEY_HOST: z.string().optional(),
    CLOUD_VALKEY_MEMORY_LIMIT_BYTES: memoryLimitEnv,
    // Directory that server-side TLS files referenced by UI-added connections
    // must live in (mirrors BETTERDB_SSH_KEY_DIR). Unset disables file paths.
    BETTERDB_TLS_CERT_DIR: z.string().optional(),

    // Storage configuration
    STORAGE_TYPE: z.enum(['sqlite', 'postgres', 'postgresql', 'turso', 'memory']).default('sqlite'),
    STORAGE_URL: z.string().url().optional(),
    STORAGE_AUTH_TOKEN: z.string().optional(),
    STORAGE_SQLITE_FILEPATH: z.string().default('./data/audit.db'),
    // PostgreSQL TLS: STORAGE_SSL_CA (file path or trusted https URL) enables
    // full chain + hostname verification; STORAGE_SSL_NO_VERIFY connects over
    // TLS without verifying the server certificate. STORAGE_SSL_CA takes
    // precedence. isTrueFlag trims whitespace on the boolean.
    STORAGE_SSL_CA: z.string().optional(),
    STORAGE_SSL_NO_VERIFY: z.string().default('false').transform(isTrueFlag),
    DB_SCHEMA: z
      .string()
      .regex(/^[a-z_][a-z0-9_]*$/)
      .max(63)
      .optional(),

    // CLI static directory override
    BETTERDB_STATIC_DIR: z.string().optional(),

    // Polling intervals
    AUDIT_POLL_INTERVAL_MS: z.coerce.number().int().min(1000).default(60000),
    CLIENT_ANALYTICS_POLL_INTERVAL_MS: z.coerce.number().int().min(1000).default(60000),
    // Client analytics rollup aggregator (defaults applied by ClientAnalyticsRollupService).
    CLIENT_ANALYTICS_WINDOW_MS: z.coerce.number().int().min(60000).optional(),
    CLIENT_ANALYTICS_ROLLUP_RETENTION_DAYS: z.coerce.number().int().min(1).optional(),
    // Unset keeps raw client snapshots forever; a positive value prunes older rows.
    CLIENT_ANALYTICS_RAW_RETENTION_DAYS: z.coerce.number().int().min(1).optional(),
    CLIENT_ANALYTICS_QUERY_BUDGET_MS: z.coerce.number().int().min(1).optional(),
    AI_OBS_POLL_INTERVAL_MS: z.coerce.number().int().min(1000).default(15000),
    ACTIVITY_RETENTION_DAYS: z
      .string()
      .optional()
      .refine((v) => v === undefined || v.trim() === '' || parseActivityRetentionDays(v) !== null, {
        message: 'ACTIVITY_RETENTION_DAYS must be a positive whole number of days',
      }),
    PLACEMENT_ACTION_RETENTION_DAYS: z
      .string()
      .optional()
      .refine((v) => v === undefined || v.trim() === '' || parseActivityRetentionDays(v) !== null, {
        message: 'PLACEMENT_ACTION_RETENTION_DAYS must be a positive whole number of days',
      }),

    // Self-hosted data retention: days of monitoring history to keep. Seeds
    // the localRetentionDays app setting when the settings row is first
    // created; unset means keep forever. Ignored in cloud mode.
    // Uses the same strict validator as the runtime seeding path, so a value
    // like "1e2" fails at boot instead of passing here and silently seeding
    // null later.
    // A present-but-blank value (LOCAL_RETENTION_DAYS= in an .env file) means
    // unset/keep-forever, not a validation failure.
    LOCAL_RETENTION_DAYS: z
      .string()
      .optional()
      .refine((v) => v === undefined || v.trim() === '' || parseRetentionDaysToken(v) !== null, {
        message: `LOCAL_RETENTION_DAYS must be a whole number of days between 1 and ${MAX_RETENTION_DAYS}`,
      }),

    // AI configuration
    AI_ENABLED: z
      .string()
      .default('false')
      .transform((v) => v === 'true'),
    OLLAMA_BASE_URL: z.string().url().default('http://localhost:11434'),
    OLLAMA_KEEP_ALIVE: z.string().default('24h'),
    AI_USE_LLM_CLASSIFICATION: z
      .string()
      .default('false')
      .transform((v) => v === 'true'),
    LANCEDB_PATH: z.string().default('./data/lancedb'),
    VALKEY_DOCS_PATH: z.string().default('./data/valkey-docs'),

    // CVE inspection (advisory refresh + per-connection scanning)
    CVE_ENABLED: z
      .string()
      .default('true')
      .transform((v) => v !== 'false'),
    CVE_GITHUB_TOKEN: optionalTrimmedString,

    // Self-hosted user control (workspace auth)
    WORKSPACE_DISABLED: z.string().default('false').transform(isTrueFlag),
    AUTH_SECRET: z.string().min(32).optional(),
    AUTH_PUBLIC_URL: z.preprocess(optionalUrl, z.string().url().optional()),
    AUTH_BROKER_URL: z.preprocess(optionalUrl, z.string().url().default(DEFAULT_AUTH_BROKER_URL)),
    AUTH_BROKER_DISABLED: z.string().default('false').transform(isTrueFlag),
    AUTH_BROKER_PUBLIC_KEY: z.string().optional(),
    AUTH_BROKER_KEY_ID: z.string().optional(),
    TRUST_PROXY: z.string().optional(),
    // Seeds the workspace owner at startup when there are no users yet
    // (auth/bootstrap-owner.ts). The secrets may come from a mounted file.
    AUTH_BOOTSTRAP_EMAIL: z.string().optional(),
    AUTH_BOOTSTRAP_EMAIL_FILE: z.string().optional(),
    AUTH_BOOTSTRAP_PASSWORD: z.string().optional(),
    AUTH_BOOTSTRAP_PASSWORD_FILE: z.string().optional(),
    AUTH_BOOTSTRAP_NAME: z.string().optional(),

    // Anomaly detection
    ANOMALY_DETECTION_ENABLED: z
      .string()
      .default('true')
      .transform((v) => v !== 'false'),
    ANOMALY_POLL_INTERVAL_MS: z.coerce.number().int().min(100).default(1000),
    ANOMALY_CACHE_TTL_MS: z.coerce.number().int().min(1000).default(3600000),
    ANOMALY_PROMETHEUS_INTERVAL_MS: z.coerce.number().int().min(1000).default(30000),
    ANOMALY_FLEET_WINDOW_MS: z.coerce.number().int().min(0).default(10000),
    ANOMALY_FLEET_MIN_FRACTION: z.coerce.number().gt(0).max(1).default(0.5),
    ANOMALY_FLEET_MIN_NODES: z.coerce.number().int().min(2).default(3),
    ANOMALY_FLEET_HOLD_MS: z.coerce.number().int().min(0).default(300000),
    ANOMALY_FAILURE_DOMAIN_ENABLED: z
      .string()
      .default('true')
      .transform((v) => !isNegativeEnvValue(v)),
    ANOMALY_OUTAGE_GROUP_WINDOW_MS: z.coerce.number().int().min(0).max(2_147_483_647).default(10000),
    ANOMALY_OUTAGE_GROUP_MIN_NODES: z.coerce.number().int().min(2).default(2),
    ANOMALY_OUTAGE_GROUP_MAX_HOLD_MS: z.coerce.number().int().min(0).default(86400000),
    ANOMALY_TOPOLOGY_DIVERGENCE_ENABLED: z
      .string()
      .default('true')
      .transform((v) => !isNegativeEnvValue(v)),
    ANOMALY_TOPOLOGY_DIVERGENCE_NODES_PER_ZONE: z.coerce.number().int().min(1).max(11).default(1),
    ANOMALY_TOPOLOGY_DIVERGENCE_RANDOM_NODES: z.coerce.number().int().min(2).max(12).default(3),
    ANOMALY_TOPOLOGY_DIVERGENCE_MIN_POLLS: z.coerce.number().int().min(1).default(3),
    ANOMALY_TOPOLOGY_DIVERGENCE_INTERVAL_MS: z.coerce.number().int().min(1000).default(5000),
    // Slowlog anomalies ignore BetterDB's own clients unless this is `false`.
    ANOMALY_SLOWLOG_IGNORE_OWN_CLIENTS: z
      .string()
      .default('true')
      .transform((v) => v !== 'false'),
    // Comma-separated client-name prefixes, for example `valkey-operator`.
    ANOMALY_SLOWLOG_IGNORE_CLIENT_PREFIXES: z.string().default(''),
    // Comma-separated lower-case `cmd` or `cmd|subcmd`, for example
    // `cluster|slot-stats,latency|histogram`.
    ANOMALY_SLOWLOG_IGNORE_COMMANDS: z.string().default(''),
    // Comma-separated lower-case latencystats names the P99 regression guard
    // skips; `cmd|*` matches every subcommand. Unset keeps the built-in admin
    // and monitoring list, set but empty evaluates every command. No default,
    // so the two stay apart.
    LATENCY_REGRESSION_IGNORE_COMMANDS: z.string().optional(),
    // Added to whichever list applies, for example `my|admincmd`.
    LATENCY_REGRESSION_EXTRA_IGNORE_COMMANDS: z.string().default(''),

    KV_CACHE_FOOTPRINT_INTERVAL_MS: z.string().optional(),
    KV_CACHE_SCAN_MAX_KEYS: z.string().optional(),
    KV_CACHE_MATCH_MAX_KEYS: z.string().optional(),
    KV_CACHE_SAMPLE_KEYS: z.string().optional(),
    KV_CACHE_UNDETECTED_RECHECK_MS: z.string().optional(),

    // License configuration (optional)
    BETTERDB_LICENSE_KEY: z.string().optional(),
    // Offline (air-gapped) license: the signed token itself, or a path to it
    BETTERDB_OFFLINE_LICENSE: z.string().optional(),
    BETTERDB_OFFLINE_LICENSE_FILE: z.string().optional(),
    // Accept unsigned entitlement responses from legacy servers (insecure)
    LICENSE_ALLOW_UNSIGNED: z.string().optional(),
    // Directory for persisted licensing state — mount a volume here in
    // containers so the offline license / signed-token grace survive restarts
    BETTERDB_DATA_DIR: z.string().optional(),
    ENTITLEMENT_URL: z.string().url().optional(),
    LICENSE_CACHE_TTL_MS: z.coerce.number().int().min(60000).optional(),
    LICENSE_MAX_STALE_MS: z.coerce.number().int().min(60000).optional(),
    LICENSE_TIMEOUT_MS: z.coerce.number().int().min(1000).max(30000).optional(),
    BETTERDB_TELEMETRY: z
      .string()
      .transform((v) => !isNegativeEnvValue(v))
      .optional(),
    TELEMETRY_PROVIDER: z.enum(['http', 'posthog', 'noop']).default('posthog'),
    POSTHOG_API_KEY: z.string().optional(),
    // Preprocess so a blank/empty value (e.g. an empty POSTHOG_HOST baked into
    // or injected around the container image) is treated as unset rather than
    // failing URL validation, matching AUTH_PUBLIC_URL above.
    POSTHOG_HOST: z.preprocess(optionalUrl, z.string().url().optional()),

    // CLI configuration
    BETTERDB_UNSAFE_CLI: z
      .string()
      .default('false')
      .transform((v) => v === 'true')
      .describe('Allow all CLI commands'),

    BETTERDB_SLOT_MIGRATION: z
      .string()
      .default('false')
      .transform((v) => v === 'true')
      .describe('Allow admins to run a suggested slot rebalance on Valkey 9.0+ clusters'),

    BETTERDB_PLACEMENT_AUTO: z
      .string()
      .default('false')
      .transform((v) => v === 'true')
      .describe('Allow admins to turn on the Auto placement mode on an Enterprise licence'),

    BETTERDB_CONFIG_ACTIONS: z
      .string()
      .default('false')
      .transform((v) => v === 'true')
      .describe('Allow admins to approve recommended config changes on the Actions page'),

    BETTERDB_TOPOLOGY_ACTIONS: z
      .string()
      .default('false')
      .transform((v) => v === 'true')
      .describe('Allow admins to approve changes to cluster membership on the Actions page'),

    BETTERDB_PERSISTENCE_ACTIONS: z
      .string()
      .default('false')
      .transform((v) => v === 'true')
      .describe('Allow admins to approve retrying a failed snapshot on the Actions page'),

    BETTERDB_ACTIONS_AUTO: z
      .string()
      .default('false')
      .transform((v) => v === 'true')
      .describe('Allow admins to turn on Auto for kinds of action on an Enterprise licence'),

    // Version check configuration
    VERSION_CHECK_INTERVAL_MS: z.coerce.number().int().min(60000).default(3600000),

    // Webhook configuration
    WEBHOOK_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).optional(),
    WEBHOOK_MAX_RESPONSE_BODY_BYTES: z.coerce.number().int().min(0).optional(),
    // Max in-memory alert hysteresis entries (alert type × connection × webhook).
    WEBHOOK_ALERT_STATE_MAX: z.coerce.number().int().min(1).optional(),
    // Private receivers webhooks may reach (comma-separated). Empty = public
    // receivers only. Ignored in cloud mode. A malformed entry fails startup.
    WEBHOOK_ALLOWED_PRIVATE_CIDRS: allowlistEnv(parseAllowedCidrs),
    WEBHOOK_ALLOWED_PRIVATE_HOSTS: allowlistEnv(parseAllowedHosts),
    // Public base URL of the web UI (e.g. https://monitor.example.com).
    // Used to build "View in BetterDB" links in Slack/Discord payloads.
    // Unset = chat messages render without the link button.
    FRONTEND_URL: z.string().url().optional(),

    // Monitor health gate
    MONITOR_RECENT_OOM_WINDOW_MS: z.coerce
      .number()
      .int()
      .min(0)
      .default(5 * 60 * 1000),
    MONITOR_RECENT_FAILOVER_WINDOW_MS: z.coerce
      .number()
      .int()
      .min(0)
      .default(2 * 60 * 1000),
    MONITOR_MEMORY_PCT_THRESHOLD: z.coerce.number().int().min(0).max(100).default(85),
    MONITOR_REPLICATION_LAG_BYTES: z.coerce
      .number()
      .int()
      .min(0)
      .default(10 * 1024 * 1024),
    MONITOR_REPLICA_IO_STALE_SEC: z.coerce.number().int().min(1).default(30),
    MONITOR_PERSISTENCE_STALL_SEC: z.coerce.number().int().min(1).default(60),
    MONITOR_PERSISTENCE_WARN_SEC: z.coerce.number().int().min(1).default(120),
    MONITOR_PERSISTENCE_CRIT_SEC: z.coerce.number().int().min(1).default(600),

    // Capture session limits. Reconcile-on-startup fails capture rows left
    // 'running' by a previous process (default: on for sqlite/memory, off for
    // shared storage); the max caps bound manual captures.
    MONITOR_CAPTURE_RECONCILE_ON_STARTUP: monitorCaptureReconcileOnStartupSchema,
    MONITOR_MAX_BYTE_CAP: monitorMaxByteCapSchema,
    MONITOR_MAX_LINE_CAP: monitorMaxLineCapSchema,

    // Sentinel loop-stall / TILT RTT-proxy thresholds (valkey-sentinel-tilt-repro).
    // Defaults bracket the 2000ms sentinel_tilt_trigger: warn well below it so the
    // leading indicator has room to fire, high at the trigger.
    SENTINEL_LOOP_STALL_WARN_MS: z.coerce.number().int().min(1).default(1500),
    SENTINEL_LOOP_STALL_HIGH_MS: z.coerce.number().int().min(1).default(2000),
    SENTINEL_LOOP_STALL_WINDOW: z.coerce.number().int().min(1).default(10),
    SENTINEL_LOOP_STALL_MIN_BREACHES: z.coerce.number().int().min(1).default(3),
    SENTINEL_LOOP_STALL_MISDIRECTED_STREAK: z.coerce.number().int().min(1).default(3),

    // Hard ceiling on a single INFO round-trip in the anomaly poller. Bounds a
    // wedged node (socket up, loop frozen) so it cannot hang polling for every
    // connection, and makes the Sentinel timeout_wedge path reachable. Must sit
    // above the TILT trigger so a merely-slow loop still records RTT samples.
    ANOMALY_INFO_TIMEOUT_MS: z.coerce.number().int().min(1).default(5000),

    // Primary without replicas (#714): how long a primary may have no synced
    // replica before a WARNING and a CRITICAL (0 turns that level off), and how
    // long a replica count stays expected after it was last seen.
    ANOMALY_PRIMARY_NO_REPLICA_WARN_MS: z.coerce.number().int().min(0).default(5000),
    ANOMALY_PRIMARY_NO_REPLICA_CRIT_MS: z.coerce.number().int().min(0).default(30000),
    ANOMALY_PRIMARY_REPLICAS_EXPECTATION_TTL_MS: z.coerce
      .number()
      .int()
      .min(1)
      .default(24 * 60 * 60 * 1000),

    // OTLP trace ingestion (AI observability Phase 2)
    OTEL_INGEST_ENABLED: z
      .string()
      .default('true')
      .transform((v) => !isNegativeEnvValue(v)),
    OTEL_INGEST_TOKEN: z.string().optional(),
    OTEL_METRICS_STALE_AFTER_MS: otelMetricsStaleAfterMsSchema,
    OTLP_DISCOVER_INSTANCES: z
      .string()
      .default('true')
      .transform((v) => !isNegativeEnvValue(v)),

    PROMETHEUS_POLL_INTERVAL_MS: z.coerce.number().int().min(1000).optional(),
    PROMETHEUS_STALENESS_MS: z.coerce.number().int().min(1000).optional(),

    PROMETHEUS_METRICS_ENABLED: z
      .string()
      .default('true')
      .transform((v) => v.trim().toLowerCase() !== 'false'),
    PROMETHEUS_METRICS_TOKEN: optionalTrimmedString,
    // Secondary metrics token meant for publication (live demo scrape access).
    // Either token is accepted; rotating this one never breaks internal scrapes
    // configured with PROMETHEUS_METRICS_TOKEN.
    PROMETHEUS_METRICS_PUBLIC_TOKEN: optionalTrimmedString,

    METRICS_EXPORT_PROFILE: z.preprocess(
      (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
      z
        .string()
        .default('full')
        .transform((v) => v.trim().toLowerCase())
        .pipe(z.enum(['vitals', 'full'])),
    ),
    METRICS_SLOT_STATS_TOP_N: topNEnv(MAX_SLOT_STATS_TOP_N, DEFAULT_SLOT_STATS_TOP_N),
    // Key-size metric families from key analytics runs. 0 disables the family;
    // the per-key cap is bounded by what the collector persists.
    METRICS_KEY_PATTERNS_TOP_N: topNEnv(MAX_KEY_PATTERNS_TOP_N, DEFAULT_KEY_PATTERNS_TOP_N),
    METRICS_KEY_DETAILS_TOP_N: topNEnv(MAX_KEY_DETAILS_TOP_N, DEFAULT_KEY_DETAILS_TOP_N),

    // OTel telemetry export (mirror of Prometheus metrics). No-op unless
    // OTEL_EXPORTER_OTLP_ENDPOINT is set.
    OTEL_TELEMETRY_ENABLED: z
      .string()
      .default('true')
      .transform((v) => v !== 'false'),
    // Gates only the OTel event/log dispatcher (OTLP /v1/logs). Set to false
    // when the OTLP endpoint is a metrics-only receiver (e.g. Prometheus's
    // native OTLP receiver) so the metrics mirror can run without every event
    // export 404ing.
    OTEL_EVENTS_ENABLED: z
      .string()
      .default('true')
      .transform((v) => !isNegativeEnvValue(v)),
    OTEL_EXPORTER_OTLP_ENDPOINT: z.string().url().or(z.literal('')).optional(),
    OTEL_METRICS_EXPORT_INTERVAL_MS: z.coerce.number().int().min(1000).default(15000),
    OTEL_METRICS_EXPORT_MODE: z.string().optional(),

    CLUSTER_AUTO_REGISTER_NODES: z.string().default('false'),
    SENTINEL_AUTO_REGISTER_NODES: z.string().default('false'),
    CLUSTER_NODE_COMMAND_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(100)
      .max(2_147_483_647)
      .default(5000),

    // Cloud mode (set by the hosted deployment; gates per-tenant auth)
    CLOUD_MODE: z.string().optional(),

    // Security
    ENCRYPTION_KEY: z.string().min(16).optional(),
  })
  .superRefine((data, ctx) => {
    // The Sentinel loop-stall RTT proxy is coherent only when warn < high and the
    // K-of-N window can actually hold K breaches. Each field is valid alone, but a
    // bad combination silently disables the detector, so fail fast at startup.
    if (data.SENTINEL_LOOP_STALL_WARN_MS >= data.SENTINEL_LOOP_STALL_HIGH_MS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'SENTINEL_LOOP_STALL_WARN_MS must be below SENTINEL_LOOP_STALL_HIGH_MS (warn is the leading indicator; high is the critical threshold)',
        path: ['SENTINEL_LOOP_STALL_WARN_MS'],
      });
    }
    if (data.SENTINEL_LOOP_STALL_MIN_BREACHES > data.SENTINEL_LOOP_STALL_WINDOW) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'SENTINEL_LOOP_STALL_MIN_BREACHES must not exceed SENTINEL_LOOP_STALL_WINDOW, or the window can never hold enough breaches and rtt_stall never fires',
        path: ['SENTINEL_LOOP_STALL_MIN_BREACHES'],
      });
    }
    if (data.ANOMALY_INFO_TIMEOUT_MS <= data.SENTINEL_LOOP_STALL_HIGH_MS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'ANOMALY_INFO_TIMEOUT_MS must exceed SENTINEL_LOOP_STALL_HIGH_MS, or a merely-slow loop is cut off as a full wedge before the RTT proxy can record it',
        path: ['ANOMALY_INFO_TIMEOUT_MS'],
      });
    }

    // Require STORAGE_URL when using postgres
    if (
      (data.STORAGE_TYPE === 'postgres' || data.STORAGE_TYPE === 'postgresql') &&
      !data.STORAGE_URL
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'STORAGE_URL is required when STORAGE_TYPE is postgres or postgresql',
        path: ['STORAGE_URL'],
      });
    }

    // Require STORAGE_URL when using turso
    if (data.STORAGE_TYPE === 'turso' && !data.STORAGE_URL) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'STORAGE_URL is required when STORAGE_TYPE is turso',
        path: ['STORAGE_URL'],
      });
    }

    // Validate STORAGE_URL is a libSQL connection string when using turso
    if (data.STORAGE_TYPE === 'turso' && data.STORAGE_URL) {
      const isLibsqlUrl =
        data.STORAGE_URL.startsWith('libsql://') ||
        data.STORAGE_URL.startsWith('https://') ||
        data.STORAGE_URL.startsWith('http://');
      if (!isLibsqlUrl) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'STORAGE_URL must be a valid libSQL connection string (libsql://, https:// or http://)',
          path: ['STORAGE_URL'],
        });
      }
      if (data.STORAGE_URL.startsWith('libsql://') && !data.STORAGE_AUTH_TOKEN) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'STORAGE_AUTH_TOKEN is required when STORAGE_URL uses libsql://',
          path: ['STORAGE_AUTH_TOKEN'],
        });
      }
      if (data.STORAGE_URL.startsWith('http://') && data.STORAGE_AUTH_TOKEN) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'STORAGE_AUTH_TOKEN cannot be used with an http:// STORAGE_URL: the token ' +
            'would cross the network in cleartext. Use https:// or libsql://, or drop ' +
            'the token for an unauthenticated local endpoint',
          path: ['STORAGE_URL'],
        });
      }
    }

    // Validate STORAGE_URL is a valid postgres URL when provided
    if (
      data.STORAGE_URL &&
      (data.STORAGE_TYPE === 'postgres' || data.STORAGE_TYPE === 'postgresql')
    ) {
      if (
        !data.STORAGE_URL.startsWith('postgres://') &&
        !data.STORAGE_URL.startsWith('postgresql://')
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'STORAGE_URL must be a valid PostgreSQL connection string (postgres:// or postgresql://)',
          path: ['STORAGE_URL'],
        });
      }
    }

    checkBootstrapOwner(data, ctx);

    if (
      data.AI_ENABLED &&
      data.OLLAMA_BASE_URL === 'http://localhost:11434' &&
      data.NODE_ENV === 'production'
    ) {
      console.warn(
        'Warning: AI is enabled in production with default Ollama URL (localhost:11434)',
      );
    }

    // In cloud mode the OTLP ingest path is allowlisted past session auth, so the
    // bearer token is the only credential guarding it. Require it rather than
    // leaving a tenant's span store open to anonymous writes.
    if (isCloudModeValue(data.CLOUD_MODE) && !data.OTEL_INGEST_TOKEN) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'OTEL_INGEST_TOKEN is required when CLOUD_MODE is set (guards OTLP trace ingestion)',
        path: ['OTEL_INGEST_TOKEN'],
      });
    }

    // In cloud mode the Prometheus metrics endpoint is allowlisted past session
    // auth, so the bearer token is the only credential guarding it. Require it
    // when the endpoint is enabled rather than leaving metrics open to anonymous scrapes.
    if (
      isCloudModeValue(data.CLOUD_MODE) &&
      data.PROMETHEUS_METRICS_ENABLED &&
      !data.PROMETHEUS_METRICS_TOKEN
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'PROMETHEUS_METRICS_TOKEN is required when CLOUD_MODE is set (guards the metrics endpoint)',
        path: ['PROMETHEUS_METRICS_TOKEN'],
      });
    }
  });

export type EnvConfig = z.infer<typeof envSchema>;

/**
 * Validates environment variables at application startup
 * Exits the process with detailed error messages if validation fails
 */
export function validateEnv(): EnvConfig {
  const result = envSchema.safeParse(process.env);

  if (!result.success) {
    console.error('\n❌ Environment validation failed:\n');

    for (const issue of result.error.issues) {
      const path = issue.path.join('.');
      console.error(`  • ${path}: ${issue.message}`);
    }

    console.error('\nPlease check your environment variables and try again.\n');
    process.exit(1);
  }

  return result.data;
}

/**
 * Type-safe environment variable access
 * Use after calling validateEnv() to get validated config
 */
export function getValidatedEnv(): EnvConfig {
  return envSchema.parse(process.env);
}
