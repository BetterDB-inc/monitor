import { accessSync, constants as fsConstants } from 'fs';
import type { DatabaseAuthMode, TlsConfig } from '@betterdb/shared';
import { isTrueFlag } from './env-normalize';
import { dbAuthModeSchema } from './env.schema';
import { normalizeMemoryLimitBytes } from '../connections/memory-limit';

export interface DatabaseConfig {
  host: string;
  port: number;
  username: string;
  password: string;
  /**
   * DB_NODE_USERNAME / DB_NODE_PASSWORD: data-node credentials when DB_HOST is
   * a Sentinel. With both unset, auto-registered nodes log in like the seed,
   * and Sentinel node fan-out has no credentials of its own, so it stays off.
   */
  nodeUsername?: string;
  nodePassword?: string;
  type: 'valkey' | 'redis' | 'auto';
  tls: boolean;
  /** Custom CA / client certificate for the env-configured connection (DB_TLS_*_FILE). */
  tlsConfig?: TlsConfig;
  /** DB_AUTH_MODE: `password` (default) or `certificate` (no AUTH; identity from the client cert). */
  authMode?: DatabaseAuthMode;
  /** DB_MEMORY_LIMIT_BYTES: the memory limit of the DB_HOST node, used while the connection has none of its own. */
  memoryLimitBytes?: number;
}

/**
 * A PEM file path named by an env var. The operator owns the environment, so
 * the path is trusted as-is (no allowlist directory). It is checked for
 * readability now so startup fails loudly rather than silently connecting
 * without the certificate, but the content is read by the adapter each time a
 * socket opens, so a rotated file (cert-manager, mounted secrets) is picked up
 * on reconnect without a restart.
 */
function pemPathFromEnv(name: string): string | undefined {
  const filePath = process.env[name]?.trim();
  if (!filePath) return undefined;
  try {
    accessSync(filePath, fsConstants.R_OK);
  } catch (error) {
    throw new Error(`${name}: cannot read ${filePath}: ${error instanceof Error ? error.message : error}`, { cause: error });
  }
  return filePath;
}

function envTlsConfig(): TlsConfig | undefined {
  // The files are TLS material; a non-TLS deployment must not fail to start
  // because a stale DB_TLS_*_FILE path is still set in its environment.
  if (!isTrueFlag(process.env.DB_TLS)) return undefined;
  const caPath = pemPathFromEnv('DB_TLS_CA_FILE');
  const certPath = pemPathFromEnv('DB_TLS_CERT_FILE');
  const keyPath = pemPathFromEnv('DB_TLS_KEY_FILE');
  const passphrase = process.env.DB_TLS_KEY_PASSPHRASE || undefined;
  if (!caPath && !certPath && !keyPath) return undefined;
  return { source: 'file', caPath, certPath, keyPath, passphrase, trustedPaths: true };
}

function envAuthMode(): DatabaseAuthMode | undefined {
  return dbAuthModeSchema.parse(process.env.DB_AUTH_MODE);
}

export interface StorageConfig {
  type: 'sqlite';
  sqlite: {
    filepath: string;
  };
  audit: {
    pollIntervalMs: number;
  };
  clientAnalytics: {
    pollIntervalMs: number;
  };
}

export interface AiConfig {
  enabled: boolean;
  ollamaUrl: string;
  ollamaKeepAlive: string;
  useLlmClassification: boolean;
  lancedbPath: string;
  valkeyDocsPath: string;
}

export interface AnomalyConfig {
  enabled: boolean;
  pollIntervalMs: number;
  cacheTtlMs: number;
  prometheusSummaryIntervalMs: number;
  fleetWindowMs: number;
  fleetMinFraction: number;
  fleetMinNodes: number;
  fleetHoldMs: number;
  outageGroupWindowMs: number;
  outageGroupMinNodes: number;
  outageGroupMaxHoldMs: number;
}

export interface AppConfig {
  database: DatabaseConfig;
  storage: StorageConfig;
  ai: AiConfig;
  anomaly: AnomalyConfig;
}

// DB_NODE_USERNAME / DB_NODE_PASSWORD. When only the password is set, the username is taken
// from DB_USERNAME. A password is never taken from DB_PASSWORD: node fan-out sends exactly these
// credentials to the addresses a Sentinel reports, and the Sentinel's password must not go there.
function dataNodeCredentials(username: string): Pick<DatabaseConfig, 'nodeUsername' | 'nodePassword'> {
  const nodeUsername = process.env.DB_NODE_USERNAME;
  const nodePassword = process.env.DB_NODE_PASSWORD;
  if (nodeUsername === undefined && nodePassword === undefined) return {};
  return { nodeUsername: nodeUsername ?? username, nodePassword };
}

export default (): AppConfig => ({
  database: {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '6379', 10),
    username: process.env.DB_USERNAME || 'default',
    password: process.env.DB_PASSWORD || '',
    ...dataNodeCredentials(process.env.DB_USERNAME || 'default'),
    type: (process.env.DB_TYPE as 'valkey' | 'redis' | 'auto') || 'auto',
    // Enable TLS for the env-configured default connection (e.g. Aiven,
    // ElastiCache Serverless, or any managed provider that requires
    // encryption). UI-added connections carry their own per-connection tls flag.
    // isTrueFlag trims whitespace so a trailing newline from a secret store does
    // not silently disable TLS.
    tls: isTrueFlag(process.env.DB_TLS),
    // Custom CA (private PKI) and client certificate (mutual TLS) for the env
    // connection, read from files so Kubernetes/Docker secrets mount directly.
    tlsConfig: envTlsConfig(),
    authMode: envAuthMode(),
    memoryLimitBytes: normalizeMemoryLimitBytes(process.env.DB_MEMORY_LIMIT_BYTES) ?? undefined,
  },
  storage: {
    type: 'sqlite',
    sqlite: {
      filepath: process.env.STORAGE_SQLITE_FILEPATH || './data/audit.db',
    },
    audit: {
      pollIntervalMs: parseInt(process.env.AUDIT_POLL_INTERVAL_MS || '60000', 10),
    },
    clientAnalytics: {
      pollIntervalMs: parseInt(process.env.CLIENT_ANALYTICS_POLL_INTERVAL_MS || '60000', 10),
    },
  },
  ai: {
    enabled: process.env.AI_ENABLED === 'true',
    ollamaUrl: process.env.OLLAMA_BASE_URL || 'http://localhost:11434',
    ollamaKeepAlive: process.env.OLLAMA_KEEP_ALIVE || '24h',
    useLlmClassification: process.env.AI_USE_LLM_CLASSIFICATION === 'true',
    lancedbPath: process.env.LANCEDB_PATH || './data/lancedb',
    valkeyDocsPath: process.env.VALKEY_DOCS_PATH || './data/valkey-docs',
  },
  anomaly: {
    enabled: process.env.ANOMALY_DETECTION_ENABLED !== 'false',
    pollIntervalMs: parseInt(process.env.ANOMALY_POLL_INTERVAL_MS || '1000', 10),
    cacheTtlMs: parseInt(process.env.ANOMALY_CACHE_TTL_MS || '3600000', 10),
    prometheusSummaryIntervalMs: parseInt(process.env.ANOMALY_PROMETHEUS_INTERVAL_MS || '30000', 10),
    fleetWindowMs: parseInt(process.env.ANOMALY_FLEET_WINDOW_MS || '10000', 10),
    fleetMinFraction: parseFloat(process.env.ANOMALY_FLEET_MIN_FRACTION || '0.5'),
    fleetMinNodes: parseInt(process.env.ANOMALY_FLEET_MIN_NODES || '3', 10),
    fleetHoldMs: parseInt(process.env.ANOMALY_FLEET_HOLD_MS || '300000', 10),
    outageGroupWindowMs: Number(process.env.ANOMALY_OUTAGE_GROUP_WINDOW_MS || '10000'),
    outageGroupMinNodes: Number(process.env.ANOMALY_OUTAGE_GROUP_MIN_NODES || '2'),
    outageGroupMaxHoldMs: Number(process.env.ANOMALY_OUTAGE_GROUP_MAX_HOLD_MS || '86400000'),
  },
});
