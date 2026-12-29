import { Injectable, Logger, OnModuleInit, OnModuleDestroy, Inject, Optional, NotFoundException, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { AgentIdentity, TopologyMembership, ConnectionStatus, CreateConnectionRequest, CredentialStatus, TestConnectionResponse, DatabaseConnectionConfig, DatabaseConnectionType, ConnectionManagedBy, InheritedMemoryLimit, NodeAvailabilityZones, normalizeManagedBy, normalizeNodeAvailabilityZones, tlsConfigStatus } from '@betterdb/shared';
import { StoragePort } from '../common/interfaces/storage-port.interface';
import { DatabasePort } from '../common/interfaces/database-port.interface';
import { UnifiedDatabaseAdapter } from '../database/adapters/unified.adapter';
import { assertAuthConfig } from '../database/adapters/tls-material';
import { encryptTlsConfig, decryptTlsConfig, sanitizeTlsConfigInput } from './tls-config-secrets';
import { SshTunnelService } from '../database/ssh/ssh-tunnel.service';
import { EnvelopeEncryptionService, getEncryptionService } from '../common/utils/encryption';
import { RuntimeCapabilityTracker } from './runtime-capability-tracker.service';
import { UsageTelemetryService } from '../telemetry/usage-telemetry.service';
import { ExternalMetricsStore } from '../external-metrics/external-metrics-store';
import { DiscoveredInstancesStore } from '../external-metrics/discovered-instances.store';
import { ExternalMetricsAdapter } from '../external-metrics/external-metrics.adapter';
import { isTrueFlag } from '../config/env-normalize';
import { isAuthErrorReply } from '../common/utils/auth-error';
import { dialsDataNodes } from './data-node-reach';
import type { DesiredNode } from '../topology/membership-diff';

export { ENV_DEFAULT_ID } from './connection.constants';
import { ENV_DEFAULT_ID } from './connection.constants';
import {
  cloudValkeyLimitSource,
  KnownMemoryLimit,
  MEMORY_LIMIT_MAX_BYTES,
  MEMORY_LIMIT_MIN_BYTES,
  MemoryLimitSource,
  normalizeMemoryLimitBytes,
} from './memory-limit';

/** Field-by-field comparison of TLS material (ignores the server-managed flags). */
function sameTlsMaterial(a: DatabaseConnectionConfig['tlsConfig'], b: DatabaseConnectionConfig['tlsConfig']): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    (a.source ?? 'inline') === (b.source ?? 'inline') &&
    (a.ca ?? '') === (b.ca ?? '') &&
    (a.caPath ?? '') === (b.caPath ?? '') &&
    (a.cert ?? '') === (b.cert ?? '') &&
    (a.certPath ?? '') === (b.certPath ?? '') &&
    (a.key ?? '') === (b.key ?? '') &&
    (a.keyPath ?? '') === (b.keyPath ?? '') &&
    (a.passphrase ?? '') === (b.passphrase ?? '') &&
    (a.trustedPaths ?? false) === (b.trustedPaths ?? false)
  );
}

export const CHILD_CONNECT_TIMEOUT_MS = 10_000;

export type ConnectionRemovalListener = (id: string) => void | Promise<void>;

function certificateHint(errorMsg: string, node: DesiredNode): string {
  if (node.hostname !== undefined || !/altnames|ERR_TLS_CERT_ALTNAME_INVALID/i.test(errorMsg)) {
    return '';
  }
  return node.source === 'cluster'
    ? ' The certificate does not cover the announced IP; set cluster-announce-hostname on the nodes so they are verified by hostname.'
    : ' The certificate does not cover the announced IP; have Sentinel announce hostnames (resolve-hostnames and announce-hostnames).';
}

async function connectWithin(adapter: DatabasePort, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const attempt = adapter.connect();
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms);
  });
  try {
    if ((await Promise.race([attempt, deadline])) !== 'timeout') return;
  } finally {
    clearTimeout(timer);
  }
  attempt.catch(() => undefined);
  void adapter.disconnect().catch(() => undefined);
  throw new Error(`Connection attempt timed out after ${ms}ms`);
}

async function disconnectWithin(adapter: DatabasePort, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const attempt = adapter.disconnect();
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms);
  });
  try {
    if ((await Promise.race([attempt, deadline])) !== 'timeout') return;
  } finally {
    clearTimeout(timer);
  }
  attempt.catch(() => undefined);
  throw new Error(`Disconnect timed out after ${ms}ms`);
}

function sameHost(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * Whether a stored record carries any secret in plaintext. Used at boot to
 * re-encrypt rows written while ENCRYPTION_KEY was unavailable (or before it
 * was introduced) as soon as a cipher is present.
 */
function hasPlaintextSecrets(config: DatabaseConnectionConfig): boolean {
  if (config.password && !config.passwordEncrypted) return true;
  if (config.nodePassword && !config.nodePasswordEncrypted) return true;
  const tlsConfig = config.tlsConfig;
  if (tlsConfig && (tlsConfig.key || tlsConfig.passphrase) && !tlsConfig.secretsEncrypted) return true;
  const tunnel = config.sshTunnel;
  if (tunnel && (tunnel.password || tunnel.privateKey || tunnel.passphrase) && !tunnel.secretsEncrypted) return true;
  return false;
}

function isRetiredAuto(config: DatabaseConnectionConfig): boolean {
  return config.membership?.origin === 'auto' && config.membership.retiredAt !== undefined;
}

function isDefaultCandidate(config: DatabaseConnectionConfig): boolean {
  return config.membership?.origin !== 'auto' && config.membership?.retiredAt === undefined;
}

function dataNodeCredentialsOf(seed: DatabaseConnectionConfig): { username?: string; password?: string } {
  return {
    username: seed.nodeUsername ?? seed.username,
    password: seed.nodePasswordEncrypted ? seed.password : seed.nodePassword ?? seed.password,
  };
}

function membershipFields(node: DesiredNode): Pick<TopologyMembership, 'nodeId' | 'source' | 'group' | 'role'> {
  return {
    nodeId: node.nodeId,
    source: node.source,
    ...(node.group !== undefined ? { group: node.group } : {}),
    ...(node.role !== undefined ? { role: node.role } : {}),
    ...(node.hostname !== undefined ? { hostname: node.hostname } : {}),
  };
}

@Injectable()
export class ConnectionRegistry implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ConnectionRegistry.name);
  private connections = new Map<string, DatabasePort>();
  private configs = new Map<string, DatabaseConnectionConfig>();
  private readonly memoryLimitSources: MemoryLimitSource[] = [cloudValkeyLimitSource];
  private serverlessAgentIds = new Set<string>();
  private defaultId: string | null = null;
  // Limits a platform reported that are another container's, by connection and node address.
  private readonly foreignMemoryLimits = new Map<string, Map<string, number>>();
  private readonly encryption: EnvelopeEncryptionService | null;
  private startupConnectionErrors: Array<{ name: string; host: string; port: number; error: string }> = [];
  private readonly seedLocks = new Map<string, Promise<unknown>>();
  private readonly observedNodeIds = new Map<string, string>();
  private readonly outsideCluster = new Set<string>();
  private readonly removalListeners = new Set<ConnectionRemovalListener>();
  // Connections whose in-memory secrets came from the environment because the
  // stored (encrypted) record could not be decrypted and no cipher is available.
  // Nothing derived from them may be written while in this state: it would land
  // in storage as plaintext. Children discovered from such a seed join the set.
  private readonly memoryOnlySecrets = new Set<string>();

  constructor(
    @Inject('STORAGE_CLIENT') private readonly storage: StoragePort,
    private readonly configService: ConfigService,
    private readonly runtimeCapabilityTracker: RuntimeCapabilityTracker,
    private readonly sshTunnelService: SshTunnelService,
    private readonly externalMetricsStore: ExternalMetricsStore,
    @Optional() private readonly usageTelemetry?: UsageTelemetryService,
    @Optional() private readonly discoveredInstances?: DiscoveredInstancesStore,
  ) {
    this.encryption = getEncryptionService();
    if (this.encryption) {
      this.logger.log('Password encryption enabled');
    } else {
      this.logger.warn(
        'ENCRYPTION_KEY not set - connection passwords will be stored in plaintext. ' +
        'Set ENCRYPTION_KEY environment variable (min 16 chars) to enable password encryption.'
      );
    }
  }

  async onModuleInit(): Promise<void> {
    await this.loadConnections();
  }

  async onModuleDestroy(): Promise<void> {
    this.logger.log('Shutting down connection registry...');
    const disconnectPromises: Promise<void>[] = [];

    for (const [id, client] of this.connections) {
      if (client.isConnected()) {
        disconnectPromises.push(
          client.disconnect()
            .then(() => this.logger.log(`Disconnected from ${id}`))
            .catch((error) => this.logger.error(`Error disconnecting ${id}: ${error instanceof Error ? error.message : error}`))
        );
      }
    }

    await Promise.allSettled(disconnectPromises);
    this.connections.clear();
    this.configs.clear();
    this.logger.log('Connection registry shut down complete');
  }

  private async loadConnections(): Promise<void> {
    const savedConnections = await this.storage.getConnections();

    if (savedConnections.length === 0) {
      // Check if DB_HOST was explicitly set in environment
      const isHostExplicitlySet = !!process.env.DB_HOST;

      if (!isHostExplicitlySet) {
        this.logger.log(
          'Waiting for database connection to be configured via the UI'
        );
        return;
      }

      // DB_HOST explicitly set - attempt connection but provide helpful guidance on failure
      const dbConfig = this.configService.get('database');
      let failure: { error: string; kept: boolean } | null = null;
      try {
        this.logger.log(`Attempting to connect to configured database: ${dbConfig?.host}:${dbConfig?.port}`);
        const connectError = await this.createEnvDefaultConnection();
        if (connectError === null) {
          this.logger.log('Successfully connected to database from environment configuration');
        } else {
          failure = { error: connectError.message, kept: true };
        }
      } catch (error) {
        failure = { error: error instanceof Error ? error.message : String(error), kept: false };
      }
      if (failure) {
        this.logger.error(
          `Failed to connect to configured database (${dbConfig?.host}:${dbConfig?.port}): ${failure.error}`
        );
        this.logger.warn(
          failure.kept
            ? 'The connection is kept and reconnected by the health checks, so a database that starts later is ' +
                'picked up. If it does not come up, verify DB_HOST, DB_PORT and the other database environment variables.'
            : 'App started without connections. Please verify your DB_HOST, DB_PORT, and other database ' +
                'environment variables are correct, or add a connection via the UI in Settings.'
        );
        this.startupConnectionErrors.push({
          name: 'Default',
          host: dbConfig?.host || 'unknown',
          port: dbConfig?.port || 0,
          error: failure.error,
        });
      }
    } else {
      for (const config of savedConnections) {
        // Decrypt password if encrypted; the env-owned default (and the nodes
        // discovered from it) follow the current environment, see syncWithEnvironment.
        let decryptedConfig = this.decryptConfig(config);
        // Heal rows that hold plaintext secrets (written while ENCRYPTION_KEY was
        // unavailable, or before it was introduced) now that a cipher is present.
        // Done before the environment sync, so a failed sync save can't leave
        // the row in plaintext.
        if (this.encryption && hasPlaintextSecrets(config) && decryptedConfig.credentialStatus !== 'decryption_failed') {
          await this.storage.saveConnection(this.encryptConfig(decryptedConfig))
            .then(() => this.logger.log(`${config.name}: re-encrypted secrets that were stored in plaintext`))
            .catch((err) => {
              this.logger.warn(`Failed to re-encrypt stored secrets for ${config.name}: ${err instanceof Error ? err.message : err}`);
            });
        }
        decryptedConfig = await this.syncWithEnvironment(decryptedConfig);

        // If decryption already failed, skip connection attempt
        if (decryptedConfig.credentialStatus === 'decryption_failed') {
          this.configs.set(config.id, decryptedConfig);
          // Create adapter anyway for reconnection attempts after key is fixed
          const adapter = this.createAdapter(decryptedConfig);
          this.connections.set(config.id, adapter);
          this.logger.warn(
            `Skipping connection to ${config.name}: credential decryption failed (${decryptedConfig.credentialError ?? 'unknown reason'}). ` +
            'Fix ENCRYPTION_KEY and restart, or use POST /connections/{id}/reconnect after fixing.'
          );
          if (config.isDefault) {
            this.defaultId = config.id;
          }
          continue;
        }

        if (isRetiredAuto(decryptedConfig)) {
          this.configs.set(config.id, decryptedConfig);
          this.connections.set(config.id, this.createAdapter(decryptedConfig));
          continue;
        }

        try {
          const adapter = this.createAdapter(decryptedConfig);
          if (decryptedConfig.membership) {
            await connectWithin(adapter, CHILD_CONNECT_TIMEOUT_MS);
          } else {
            await adapter.connect();
          }
          this.connections.set(config.id, adapter);
          // Trust-on-first-use: persist a newly-learned SSH host key so it is
          // verified on the next startup.
          if (this.captureLearnedHostKey(decryptedConfig, adapter)) {
            await this.persistLearnedHostKey(decryptedConfig);
          }
          // Mark credentials as valid after successful connection
          this.configs.set(config.id, { ...decryptedConfig, credentialStatus: 'valid' });
          this.logger.log(`Connected to ${config.name} (${config.host}:${config.port})`);

          if (config.isDefault) {
            this.defaultId = config.id;
          }
        } catch (error) {
          const errorMsg = error instanceof Error ? error.message : 'Unknown error';
          this.logger.warn(`Failed to connect to ${config.name}: ${errorMsg}`);

          // Check if this is an authentication error
          const isAuthError = this.isAuthenticationError(errorMsg);
          const credentialStatus = isAuthError ? 'invalid' : 'unknown';

          this.configs.set(config.id, {
            ...decryptedConfig,
            credentialStatus,
            credentialError: isAuthError ? errorMsg : undefined,
          });

          // Still store the adapter even if connection failed - allows reconnection
          const adapter = this.createAdapter(decryptedConfig);
          this.connections.set(config.id, adapter);

          if (config.isDefault) {
            this.defaultId = config.id;
          }

          this.startupConnectionErrors.push({
            name: config.name,
            host: config.host,
            port: config.port,
            error: errorMsg,
          });
        }
      }

      // Ensure we have a default
      const fallbackId = this.defaultId ? null : this.pickDefaultCandidate();
      if (fallbackId) {
        this.defaultId = fallbackId;
        await this.setDefault(fallbackId);
      }
    }

    this.logger.log(`Loaded ${this.configs.size} connection(s), default: ${this.defaultId}`);
  }

  /**
   * Check if an error message indicates an authentication failure
   */
  private isAuthenticationError(errorMsg: string): boolean {
    // Client-side wordings (an SSH or TLS layer) come without a server reply code.
    return isAuthErrorReply(errorMsg) || /invalid password|authentication failed/i.test(errorMsg);
  }

  /** Why an OTLP push (external) request is invalid, or null when it is fine. Shared by test and save. */
  private externalRequestRejection(request: CreateConnectionRequest): string | null {
    if (request.password || request.username || request.nodePassword || request.nodeUsername || request.tls || request.tlsConfig || request.authMode === 'certificate' || request.sshTunnel?.enabled) {
      return 'OTLP push connections take no credentials, TLS or SSH tunnel';
    }
    return null;
  }

  private assertValidExternalRequest(request: CreateConnectionRequest): void {
    const rejection = this.externalRequestRejection(request);
    if (rejection) {
      throw new Error(rejection);
    }
    if (this.findIdByHostPort(request.host, request.port)) {
      throw new Error(`A connection for ${request.host}:${request.port} already exists`);
    }
  }

  /**
   * The env-configured default connection is persisted once so it survives a
   * restart without DB_HOST, but while DB_HOST is set the environment is its
   * source of truth: host, port, credentials, TLS flag, TLS material and auth
   * mode are all rebuilt from the current `database` config on every load, and
   * the stored copy is rewritten only when something differs. That is what makes
   * a rotated DB_PASSWORD or DB_TLS_*_FILE, or a newly enabled DB_TLS, take
   * effect on restart, and it never persists a record derived from a failed
   * decrypt (the password comes from the environment, not from storage).
   *
   * Nodes auto-registered from the env default inherit its credentials, TLS
   * flag, material and auth mode the same way, so they authenticate with the
   * rotated password and present the rotated certificate too. Adopted children
   * (user-created connections matched into the topology) keep their own settings.
   *
   * A record whose stored secrets failed to decrypt is always rebuilt: the
   * environment supplies every secret, so this is the recovery path for a
   * changed ENCRYPTION_KEY and it must not depend on the env password happening
   * to differ from the (now unreadable) stored one.
   */
  private async syncWithEnvironment(config: DatabaseConnectionConfig): Promise<DatabaseConnectionConfig> {
    if (!process.env.DB_HOST) {
      return config;
    }
    const dbConfig = this.configService.get('database');
    if (!dbConfig) {
      return config;
    }
    const envTlsConfig: DatabaseConnectionConfig['tlsConfig'] = dbConfig.tlsConfig
      ? { ...dbConfig.tlsConfig, secretsEncrypted: false }
      : undefined;

    const decryptFailed = config.credentialStatus === 'decryption_failed';
    const sameCredentials =
      !decryptFailed &&
      (config.username ?? '') === (dbConfig.username ?? '') &&
      (config.password ?? '') === (dbConfig.password ?? '');
    // An empty value ('' means no username, or no password) is not the same as unset (falls
    // back to DB_*), and storage keeps the difference.
    const sameNodeCredentials =
      !config.nodePasswordEncrypted &&
      config.nodeUsername === dbConfig.nodeUsername &&
      config.nodePassword === dbConfig.nodePassword;
    // What auto-registered children log in with, as addManagedChild derives it: the data-node
    // credentials when set, else the seed's own.
    const childCredentials = {
      username: dbConfig.nodeUsername ?? dbConfig.username,
      password: dbConfig.nodePassword ?? dbConfig.password,
    };
    const sameChildCredentials =
      !decryptFailed &&
      (config.username ?? '') === (childCredentials.username ?? '') &&
      (config.password ?? '') === (childCredentials.password ?? '');
    const sameTls =
      (config.tls ?? false) === (dbConfig.tls ?? false) &&
      sameTlsMaterial(config.tlsConfig, envTlsConfig) &&
      (config.authMode ?? 'password') === (dbConfig.authMode ?? 'password');

    let synced: DatabaseConnectionConfig;
    if (config.id === ENV_DEFAULT_ID) {
      const same =
        sameCredentials &&
        sameNodeCredentials &&
        sameTls &&
        config.host === dbConfig.host &&
        config.port === dbConfig.port;
      if (same) {
        return config;
      }
      synced = {
        ...config,
        host: dbConfig.host,
        port: dbConfig.port,
        username: dbConfig.username,
        password: dbConfig.password,
        passwordEncrypted: false,
        nodeUsername: dbConfig.nodeUsername,
        nodePassword: dbConfig.nodePassword,
        nodePasswordEncrypted: false,
        tls: dbConfig.tls ?? false,
        tlsConfig: envTlsConfig,
        authMode: dbConfig.authMode,
        // Everything that could have failed to decrypt was just replaced from env.
        credentialStatus: 'unknown',
        credentialError: undefined,
        updatedAt: Date.now(),
      };
      this.logger.log('Default connection updated from the environment (DB_* settings changed since it was stored)');
    } else if (config.membership?.seedId === ENV_DEFAULT_ID && config.membership.origin === 'auto') {
      if (sameChildCredentials && sameTls) {
        return config;
      }
      // Same derivation as addManagedChild (see childCredentials).
      synced = {
        ...config,
        username: childCredentials.username,
        password: childCredentials.password,
        passwordEncrypted: false,
        tls: dbConfig.tls ?? false,
        tlsConfig: envTlsConfig,
        authMode: dbConfig.authMode,
        credentialStatus: 'unknown',
        credentialError: undefined,
        updatedAt: Date.now(),
      };
      this.logger.log(`${config.name}: credentials and TLS settings updated from the environment (follows the default connection)`);
    } else {
      return config;
    }

    // An encrypted node password that could not be read is kept as ciphertext with its flag
    // set: the seed's own password may have nothing to decrypt, so check it on its own.
    const nodePasswordUnreadable = config.nodePasswordEncrypted === true;
    if ((decryptFailed || nodePasswordUnreadable) && !this.encryption) {
      // The stored record is encrypted and the cipher is missing: persisting the
      // rebuilt record would write the password and TLS passphrase in plaintext,
      // and once ENCRYPTION_KEY returns they would compare equal to the
      // environment and never be re-encrypted. Use the environment values in
      // memory only, leave storage untouched, and remember that every other
      // write path (learned host keys, discovered children) must do the same.
      this.memoryOnlySecrets.add(config.id);
      this.logger.warn(
        `${config.name}: credentials taken from the environment but not persisted ` +
          '(ENCRYPTION_KEY is not set; the stored encrypted record is kept)',
      );
      return synced;
    }
    this.memoryOnlySecrets.delete(config.id);

    await this.storage.saveConnection(this.encryptConfig(synced)).catch((err) => {
      this.logger.warn(`Failed to persist environment-synced settings for ${config.name}: ${err instanceof Error ? err.message : err}`);
    });
    return synced;
  }

  /**
   * Stores and registers the default connection from the environment, also when it cannot
   * connect yet: it is then kept like a stored connection that failed at boot, and the health
   * checks reconnect it, so a database that starts after BetterDB is picked up without a
   * restart. Returns the connect error, or null when it connected. Throws, storing nothing,
   * when the settings cannot work (certificate auth without TLS, for example), the credentials
   * are refused, or the record cannot be stored.
   */
  private async createEnvDefaultConnection(): Promise<Error | null> {
    const dbConfig = this.configService.get('database');
    if (!dbConfig) {
      throw new Error('Database configuration not found');
    }

    const now = Date.now();
    const config: DatabaseConnectionConfig = {
      id: ENV_DEFAULT_ID,
      name: 'Default',
      host: dbConfig.host,
      port: dbConfig.port,
      username: dbConfig.username,
      password: dbConfig.password,
      nodeUsername: dbConfig.nodeUsername,
      nodePassword: dbConfig.nodePassword,
      dbIndex: 0,
      tls: dbConfig.tls ?? false,
      tlsConfig: dbConfig.tlsConfig,
      authMode: dbConfig.authMode,
      isDefault: true,
      createdAt: now,
      updatedAt: now,
    };
    assertAuthConfig(config);

    const adapter = this.createAdapter(config);
    let connectError: Error | null = null;
    try {
      await adapter.connect();
    } catch (error) {
      connectError = error instanceof Error ? error : new Error(String(error));
      // Refused credentials will not work later either: store nothing, rather than have the
      // health checks send the wrong password every 10 seconds.
      if (this.isAuthenticationError(connectError.message)) {
        await adapter.disconnect().catch(() => undefined);
        throw connectError;
      }
      // The adapter drops its client on a failed connect; the health checks reconnect it.
    }

    try {
      // Store encrypted config in DB, decrypted config in memory
      await this.storage.saveConnection(this.encryptConfig(config));
    } catch (error) {
      // Storage failed - disconnect the adapter to prevent leaks
      await adapter.disconnect().catch(() => { });
      this.logger.error(`Failed to persist default connection: ${error instanceof Error ? error.message : error}`);
      throw error;
    }

    this.configs.set(config.id, {
      ...config,
      credentialStatus: connectError === null ? 'valid' : 'unknown',
    });
    this.connections.set(config.id, adapter);
    this.defaultId = config.id;
    if (connectError === null) {
      const envCaps = adapter.getCapabilities();
      this.usageTelemetry?.trackDbConnect({
        connectionType: config.host === 'agent' ? 'agent' : 'direct',
        isFirstConnection: true,
        host: config.host,
        port: config.port,
        tls: config.tls ?? false,
        dbType: envCaps.dbType ?? 'unknown',
        dbVersion: envCaps.version ?? 'unknown',
      });
      this.logger.log('Created and connected to default connection from env vars');
    }
    return connectError;
  }

  createAdapter(config: DatabaseConnectionConfig, connectionName?: string): DatabasePort {
    if (config.connectionType === 'external') {
      return new ExternalMetricsAdapter(config.id, this.externalMetricsStore);
    }
    return new UnifiedDatabaseAdapter({
      host: config.host,
      port: config.port,
      username: config.username || 'default',
      password: config.password || '',
      dbIndex: config.dbIndex,
      connectionName,
      tls: config.tls,
      tlsServername: config.membership?.origin === 'auto' ? config.membership.hostname : undefined,
      tlsConfig: config.tlsConfig,
      authMode: config.authMode,
      connectionId: config.id,
      sshTunnel: config.sshTunnel,
      sshTunnelService: config.sshTunnel?.enabled ? this.sshTunnelService : undefined,
    });
  }

  /**
   * Encrypt password in config for storage.
   * Returns a new config object with encrypted password.
   */
  private encryptConfig(config: DatabaseConnectionConfig): DatabaseConnectionConfig {
    let result = config;

    if (this.encryption && config.password) {
      result = {
        ...result,
        password: this.encryption.encrypt(config.password),
        passwordEncrypted: true,
      };
    }

    if (this.encryption && config.nodePassword && !config.nodePasswordEncrypted) {
      result = {
        ...result,
        nodePassword: this.encryption.encrypt(config.nodePassword),
        nodePasswordEncrypted: true,
      };
    }

    result = {
      ...result,
      sshTunnel: this.encryptSshTunnel(result.sshTunnel),
      tlsConfig: encryptTlsConfig(result.tlsConfig, this.encryption),
    };
    return result;
  }

  /**
   * Strip server-managed fields from a caller-supplied SSH tunnel. In
   * particular `secretsEncrypted` must never be trusted from input, or a client
   * could submit plaintext secrets flagged as already-encrypted and bypass
   * encryption at rest.
   */
  private sanitizeSshTunnelInput(
    tunnel: DatabaseConnectionConfig['sshTunnel'],
  ): DatabaseConnectionConfig['sshTunnel'] {
    if (!tunnel) return tunnel;
    const { secretsEncrypted: _ignored, ...rest } = tunnel;
    // Normalise a blank/whitespace-only fingerprint to undefined so the pinned
    // status reported by list() matches the runtime behaviour (the tunnel
    // service trims it and skips verification when empty).
    const hostKeyFingerprint = rest.hostKeyFingerprint?.trim() || undefined;
    return { ...rest, hostKeyFingerprint, secretsEncrypted: false };
  }

  /**
   * Whether a record's secrets exist only in memory (see memoryOnlySecrets):
   * the record itself, or an auto-registered child of such a seed (it inherits
   * the seed's secrets), must not be written. An adopted child keeps its own
   * stored credentials, so the seed's state says nothing about it.
   */
  private secretsAreMemoryOnly(config: Pick<DatabaseConnectionConfig, 'id' | 'membership'>): boolean {
    if (this.memoryOnlySecrets.has(config.id)) return true;
    const membership = config.membership;
    return membership?.origin === 'auto' && this.memoryOnlySecrets.has(membership.seedId);
  }

  /** Persist a config after a host key was learned, unless that would write plaintext secrets. */
  private async persistLearnedHostKey(config: DatabaseConnectionConfig): Promise<void> {
    if (this.secretsAreMemoryOnly(config)) {
      this.logger.warn(`${config.name}: learned SSH host key kept in memory only (ENCRYPTION_KEY is not set; the stored encrypted record is kept)`);
      return;
    }
    await this.storage.saveConnection(this.encryptConfig(config)).catch((err) => {
      this.logger.warn(`Failed to persist learned SSH host key for ${config.name}: ${err instanceof Error ? err.message : err}`);
    });
  }

  /**
   * Trust-on-first-use: if a tunnelled connection has no pinned host-key
   * fingerprint and the adapter observed one on connect, fold it into the
   * config (mutated in place) so the caller persists it. Returns whether a new
   * fingerprint was captured. `hostKeyFingerprint` is not a secret.
   */
  private captureLearnedHostKey(config: DatabaseConnectionConfig, adapter: DatabasePort): boolean {
    if (!config.sshTunnel?.enabled || config.sshTunnel.hostKeyFingerprint) {
      return false;
    }
    const fingerprint = adapter.getObservedHostKeyFingerprint?.();
    if (!fingerprint) {
      return false;
    }
    config.sshTunnel = { ...config.sshTunnel, hostKeyFingerprint: fingerprint };
    this.logger.log(`Pinned SSH host key for ${config.name} on first use (${fingerprint})`);
    return true;
  }

  async pinLearnedSshHostKey(id: string, fingerprint: string): Promise<void> {
    const seedId = this.configs.get(id)?.membership?.seedId ?? id;
    await this.withSeedLock(seedId, async () => {
      const config = this.configs.get(id);
      if (!config?.sshTunnel?.enabled || config.sshTunnel.hostKeyFingerprint) {
        return;
      }
      config.sshTunnel = { ...config.sshTunnel, hostKeyFingerprint: fingerprint };
      this.logger.log(`Pinned SSH host key for ${config.name} on first use (${fingerprint})`);
      await this.persistLearnedHostKey(config);
    });
  }

  /**
   * Encrypt the secret fields of an SSH tunnel config for storage. `privateKeyPath`
   * is a filesystem path, not a secret, and is left as-is.
   */
  private encryptSshTunnel(
    tunnel: DatabaseConnectionConfig['sshTunnel'],
  ): DatabaseConnectionConfig['sshTunnel'] {
    if (!tunnel || !this.encryption || tunnel.secretsEncrypted) {
      return tunnel;
    }
    return {
      ...tunnel,
      password: tunnel.password ? this.encryption.encrypt(tunnel.password) : tunnel.password,
      privateKey: tunnel.privateKey ? this.encryption.encrypt(tunnel.privateKey) : tunnel.privateKey,
      passphrase: tunnel.passphrase ? this.encryption.encrypt(tunnel.passphrase) : tunnel.passphrase,
      secretsEncrypted: true,
    };
  }

  /**
   * Decrypt the secret fields of a persisted SSH tunnel config for use.
   * Returns the tunnel with its secrets dropped if the key is unavailable or
   * wrong, and reports that through `onError` so the caller treats the record
   * as a credential-decryption failure (it must never be written back, or the
   * ciphertext would be replaced by the dropped fields).
   */
  private decryptSshTunnel(
    tunnel: DatabaseConnectionConfig['sshTunnel'],
    onError: (message: string) => void = () => undefined,
  ): DatabaseConnectionConfig['sshTunnel'] {
    if (!tunnel || !tunnel.secretsEncrypted) {
      return tunnel;
    }
    const hasSecrets = Boolean(tunnel.password || tunnel.privateKey || tunnel.passphrase);
    const dropped: DatabaseConnectionConfig['sshTunnel'] = {
      ...tunnel,
      password: undefined,
      privateKey: undefined,
      passphrase: undefined,
      secretsEncrypted: false,
    };
    if (!this.encryption) {
      if (hasSecrets) {
        onError('ENCRYPTION_KEY not set but SSH tunnel secrets are encrypted; tunnel credentials unavailable');
      }
      return dropped;
    }
    try {
      return {
        ...tunnel,
        password: tunnel.password ? this.encryption.decrypt(tunnel.password) : tunnel.password,
        privateKey: tunnel.privateKey ? this.encryption.decrypt(tunnel.privateKey) : tunnel.privateKey,
        passphrase: tunnel.passphrase ? this.encryption.decrypt(tunnel.passphrase) : tunnel.passphrase,
        secretsEncrypted: false,
      };
    } catch (error) {
      if (hasSecrets) {
        onError(`Failed to decrypt SSH tunnel secrets: ${error instanceof Error ? error.message : error}`);
      }
      return dropped;
    }
  }

  private decryptConfig(config: DatabaseConnectionConfig): DatabaseConnectionConfig {
    const decrypted = this.decryptSeedPassword(config);
    if (!config.nodePasswordEncrypted || !config.nodePassword) {
      return decrypted;
    }
    if (!this.encryption) {
      this.logger.error(
        `Cannot decrypt data node password for ${config.name}: ENCRYPTION_KEY not set but password is encrypted. ` +
        'Discovered data nodes will use the seed credentials.'
      );
      return { ...decrypted, nodePassword: config.nodePassword, nodePasswordEncrypted: true };
    }
    try {
      return { ...decrypted, nodePassword: this.encryption.decrypt(config.nodePassword), nodePasswordEncrypted: false };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Decryption failed';
      this.logger.error(
        `Could not decrypt the data node password for ${config.name}: ${errorMsg}. ` +
        "Discovered data nodes will use the seed's password."
      );
      return { ...decrypted, nodePassword: config.nodePassword, nodePasswordEncrypted: true };
    }
  }

  /**
   * Decrypt password in config for use.
   * Returns a new config object with decrypted password.
   * Sets credentialStatus to 'decryption_failed' if decryption fails.
   */
  private decryptSeedPassword(config: DatabaseConnectionConfig): DatabaseConnectionConfig {
    let secretError: string | undefined;
    const reportSecretError = (message: string) => {
      secretError ??= message;
      this.logger.error(`${config.name}: ${message}`);
    };
    const sshTunnel = this.decryptSshTunnel(config.sshTunnel, reportSecretError);
    const tlsConfig = decryptTlsConfig(config.tlsConfig, this.encryption, reportSecretError);
    // A dropped TLS client key or SSH tunnel secret is a credential-decryption
    // failure just like a dropped password: the connection cannot authenticate
    // until ENCRYPTION_KEY is fixed, reconnect() only re-reads storage for
    // decryption_failed, and the status keeps every write path (boot
    // re-encryption, environment sync) from persisting the dropped fields over
    // the stored ciphertext.
    const secretFailure: Pick<DatabaseConnectionConfig, 'credentialStatus' | 'credentialError'> = secretError
      ? { credentialStatus: 'decryption_failed', credentialError: secretError }
      : {};

    if (!config.passwordEncrypted || !config.password) {
      return { ...config, sshTunnel, tlsConfig, credentialStatus: 'unknown', ...secretFailure };
    }

    if (!this.encryption) {
      const errorMsg = 'ENCRYPTION_KEY not set but password is encrypted';
      this.logger.error(
        `Cannot decrypt password for ${config.name}: ${errorMsg}. ` +
        'The password was encrypted but the key is not available.'
      );
      return {
        ...config,
        sshTunnel,
        tlsConfig,
        password: undefined,
        credentialStatus: 'decryption_failed',
        credentialError: errorMsg,
      };
    }

    try {
      return {
        ...config,
        sshTunnel,
        tlsConfig,
        password: this.encryption.decrypt(config.password),
        passwordEncrypted: false, // Mark as decrypted in memory
        credentialStatus: 'unknown', // Will be validated on connection attempt
        ...secretFailure,
      };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Decryption failed';
      this.logger.error(
        `Failed to decrypt password for ${config.name}: ${errorMsg}`
      );
      return {
        ...config,
        sshTunnel,
        tlsConfig,
        password: undefined,
        credentialStatus: 'decryption_failed',
        credentialError: errorMsg,
      };
    }
  }

  get(id?: string): DatabasePort {
    const targetId = id || this.defaultId;
    if (!targetId) {
      throw new NotFoundException('No connection available');
    }

    const connection = this.connections.get(targetId);
    if (!connection) {
      throw new NotFoundException(
        `Connection '${targetId}' not found. Use GET /connections to list available connections.`
      );
    }

    return connection;
  }

  getDefault(): DatabasePort {
    return this.get();
  }

  getDefaultId(): string | null {
    return this.defaultId;
  }

  getConfig(id?: string): DatabaseConnectionConfig | null {
    const targetId = id || this.defaultId;
    if (!targetId) return null;
    return this.configs.get(targetId) || null;
  }

  async addConnection(request: CreateConnectionRequest): Promise<string> {
    if (request.connectionType === 'external') {
      this.assertValidExternalRequest(request);
    } else if (this.findByHostPort(request.host, request.port)?.connectionType === 'external') {
      throw new Error(`${request.host}:${request.port} is already registered as an OTLP push connection`);
    }

    const id = randomUUID();
    const now = Date.now();

    const config: DatabaseConnectionConfig = {
      id,
      name: request.name,
      host: request.host,
      port: request.port,
      username: request.username,
      password: request.password,
      nodeUsername: request.nodeUsername,
      nodePassword: request.nodePassword,
      dbIndex: request.dbIndex,
      tls: request.tls,
      // Material is meaningless (and would still be stored encrypted) without TLS.
      tlsConfig: request.tls ? sanitizeTlsConfigInput(request.tlsConfig) : undefined,
      authMode: request.authMode,
      sshTunnel: this.sanitizeSshTunnelInput(request.sshTunnel),
      connectionType: request.connectionType,
      isDefault: false, // Will be set via setDefault() if requested
      createdAt: now,
      updatedAt: now,
    };
    if (config.connectionType !== 'external') {
      assertAuthConfig(config);
    }

    // Create and connect adapter BEFORE persisting to storage
    // This ensures we don't end up with config in storage but no working connection
    const connectionType = config.host === 'agent' ? 'agent' : (config.connectionType ?? 'direct');
    const adapter = this.createAdapter(config);
    try {
      await adapter.connect();
    } catch (error) {
      // Connection failed - don't persist anything
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Failed to connect to ${config.name}: ${errorMsg}`);
      this.usageTelemetry?.trackDbConnectFailed({
        connectionType,
        isFirstConnection: this.configs.size === 0,
        host: config.host,
        port: config.port,
        tls: config.tls ?? false,
        error: errorMsg,
      });
      throw new Error(`Connection failed: ${errorMsg}`);
    }

    // Validation parity with testConnection: a live connection tolerates a
    // rejected SELECT by falling back to db0 (so stored configs survive an
    // upgrade), but Save must not silently persist a connection that monitors
    // a different database than the user asked for.
    if (
      adapter instanceof UnifiedDatabaseAdapter &&
      (config.dbIndex ?? 0) > 0 &&
      adapter.getActiveDbIndex() !== config.dbIndex
    ) {
      await adapter.disconnect().catch(() => {});
      throw new Error(
        `Connection failed: could not SELECT database ${config.dbIndex} — the server rejected it (index out of range, cluster mode, or ACL without +select)`,
      );
    }

    // Connection succeeded - now persist state
    // If storage fails, disconnect the adapter to prevent leaks
    try {
      const caps = adapter.getCapabilities();
      // Trust-on-first-use: capture the SSH host key so it is pinned from now on.
      this.captureLearnedHostKey(config, adapter);
      // Store encrypted config in DB, decrypted config in memory
      await this.storage.saveConnection(this.encryptConfig(config));
      // Mark credentials as valid since connection succeeded
      this.configs.set(id, { ...config, credentialStatus: 'valid' });
      this.connections.set(id, adapter);

      // Handle setAsDefault parameter
      if (request.setAsDefault) {
        await this.setDefault(id);
      }

      this.usageTelemetry?.trackDbConnect({
        connectionType,
        isFirstConnection: this.configs.size === 1,
        host: config.host,
        port: config.port,
        tls: config.tls ?? false,
        dbType: caps.dbType ?? 'unknown',
        dbVersion: caps.version ?? 'unknown',
      });

      this.logger.log(`Added connection: ${config.name} (${config.host}:${config.port})`);
      this.discoveredInstances?.forget(config.host, config.port);
      this.forgetPushedIdentity(request);
      return id;
    } catch (error) {
      // Storage failed - disconnect the adapter to prevent leaks
      await adapter.disconnect().catch(() => { });
      this.logger.error(`Failed to persist connection ${config.name}: ${error instanceof Error ? error.message : error}`);
      throw error;
    }
  }

  private forgetPushedIdentity(request: CreateConnectionRequest): void {
    const { discoveredHost, discoveredPort } = request;
    if (request.connectionType !== 'external' || !discoveredHost || !discoveredPort) return;
    const samePushedAddress =
      discoveredHost.toLowerCase() === request.host.toLowerCase() && discoveredPort === request.port;
    if (samePushedAddress) return;
    this.discoveredInstances?.forgetPushed(discoveredHost, discoveredPort, Date.now());
  }

  addConnectionRemovalListener(listener: ConnectionRemovalListener): () => void {
    this.removalListeners.add(listener);
    return () => {
      this.removalListeners.delete(listener);
    };
  }

  private notifyRemoved(id: string): void {
    const report = (error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Connection removal listener failed for ${id}: ${reason}`);
    };
    for (const listener of this.removalListeners) {
      try {
        void Promise.resolve(listener(id)).catch(report);
      } catch (error: unknown) {
        report(error);
      }
    }
  }

  async removeConnection(id: string): Promise<void> {
    // While DB_HOST is set the environment owns this connection and would bring it back on the
    // next start. Once it is unset, the stored connection (also one that never connected, from
    // a mistyped DB_HOST) can be removed like any other.
    if (id === ENV_DEFAULT_ID && process.env.DB_HOST) {
      throw new Error('Cannot remove the default environment connection while DB_HOST is set');
    }
    const config = this.configs.get(id);
    if (config && !config.membership) {
      await this.withSeedLock(id, async () => {
        for (const member of this.listMembers(id)) {
          if (member.membership?.origin === 'auto') {
            await this.removeOne(member.id);
          } else {
            await this.setMembership(member.id, undefined);
          }
        }
        await this.removeOne(id);
      });
      return;
    }
    if (config?.membership) {
      await this.withSeedLock(config.membership.seedId, () => this.removeOne(id));
      return;
    }
    await this.removeOne(id);
  }

  private async removeOne(id: string): Promise<void> {
    const removedConfig = this.configs.get(id);
    const connection = this.connections.get(id);
    if (connection) {
      // Always disconnect, even if isConnected() is false: an SSH tunnel can be
      // up while the Valkey client is down, and only disconnect() tears the
      // tunnel down. disconnect() tolerates an already-closed client.
      await connection.disconnect().catch((err) => {
        this.logger.warn(`Failed to disconnect ${id} during removal: ${err instanceof Error ? err.message : err}`);
      });
    }

    this.connections.delete(id);
    this.configs.delete(id);
    this.resetSessionState(id);
    this.externalMetricsStore.clear(id);
    await this.storage.deleteConnection(id);
    this.notifyRemoved(id);

    if (removedConfig) {
      this.usageTelemetry?.trackDbRemove({
        connectionType: removedConfig.host === 'agent' ? 'agent' : (removedConfig.connectionType ?? 'direct'),
        remainingConnections: this.configs.size,
      });
    }

    if (this.defaultId === id) {
      const fallbackId = this.pickDefaultCandidate();
      if (fallbackId) {
        await this.setDefault(fallbackId);
      } else {
        this.defaultId = null;
      }
    }

    this.logger.log(`Removed connection: ${id}`);
  }

  async setDefault(id: string): Promise<void> {
    if (!this.configs.has(id)) {
      throw new NotFoundException(
        `Connection '${id}' not found. Use GET /connections to list available connections.`
      );
    }
    if (this.configs.get(id)!.membership?.origin === 'auto') {
      throw new BadRequestException(`Connection '${id}' is an auto-registered cluster node and cannot be the default.`);
    }

    // Unmark old default (create new object instead of mutating)
    if (this.defaultId && this.defaultId !== id) {
      const oldConfig = this.configs.get(this.defaultId);
      if (oldConfig) {
        this.configs.set(this.defaultId, { ...oldConfig, isDefault: false });
        await this.storage.updateConnection(this.defaultId, { isDefault: false });
      }
    }

    // Mark new default (create new object instead of mutating)
    const newConfig = this.configs.get(id)!;
    this.configs.set(id, { ...newConfig, isDefault: true });
    await this.storage.updateConnection(id, { isDefault: true });
    this.defaultId = id;

    const connection = this.connections.get(id);
    let dbType = 'unknown';
    let dbVersion = 'unknown';
    try {
      const caps = connection?.getCapabilities();
      dbType = caps?.dbType ?? 'unknown';
      dbVersion = caps?.version ?? 'unknown';
    } catch { /* capabilities unavailable */ }
    this.usageTelemetry?.trackDbSwitch(this.configs.size, dbType, dbVersion);
    this.logger.log(`Set default connection: ${id}`);
  }

  async testConnection(request: CreateConnectionRequest): Promise<TestConnectionResponse> {
    if (request.connectionType === 'external') {
      // Same rule as addConnection, so a test cannot pass for a config save rejects.
      const rejection = this.externalRequestRejection(request);
      return rejection ? { success: false, error: rejection } : { success: true, message: 'Waiting for first OTLP sample' };
    }
    // Validate the sanitized material, as addConnection does, so test and save agree.
    const tlsConfig = request.tls ? sanitizeTlsConfigInput(request.tlsConfig) : undefined;
    try {
      assertAuthConfig({ tls: request.tls, tlsConfig, authMode: request.authMode });
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Invalid TLS configuration' };
    }
    const adapter = new UnifiedDatabaseAdapter({
      host: request.host,
      port: request.port,
      username: request.username || 'default',
      password: request.password || '',
      tls: request.tls,
      tlsConfig,
      authMode: request.authMode,
      dbIndex: request.dbIndex,
      // Unique id so a test tunnel never collides with a live connection's tunnel.
      connectionId: `test:${randomUUID()}`,
      sshTunnel: this.sanitizeSshTunnelInput(request.sshTunnel),
      sshTunnelService: request.sshTunnel?.enabled ? this.sshTunnelService : undefined,
    });

    try {
      await adapter.connect();
      // A live connection tolerates a rejected SELECT by falling back to db0
      // (availability), but a TEST is validation: surface the bad index here
      // so the user fixes it before saving instead of silently monitoring db0.
      if ((request.dbIndex ?? 0) > 0 && adapter.getActiveDbIndex() !== request.dbIndex) {
        await adapter.disconnect();
        return {
          success: false,
          error: `Could not SELECT database ${request.dbIndex} — the server rejected it (index out of range, cluster mode, or ACL without +select)`,
        };
      }
      const capabilities = adapter.getCapabilities();
      const authenticatedUser = adapter.getAuthenticatedUser?.();
      await adapter.disconnect();

      this.usageTelemetry?.trackTestConnection({
        success: true,
        host: request.host,
        port: request.port,
        tls: request.tls ?? false,
        dbType: capabilities.dbType ?? 'unknown',
        dbVersion: capabilities.version ?? 'unknown',
      });

      return {
        success: true,
        authenticatedUser,
        capabilities: {
          dbType: capabilities.dbType,
          version: capabilities.version,
          supportsCommandLog: capabilities.hasCommandLog,
          supportsSlotStats: capabilities.hasSlotStats,
          clusterEnabled: capabilities.clusterEnabled,
          isSentinel: capabilities.isSentinel,
          isProxy: capabilities.isProxy,
        },
      };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Connection failed';

      this.usageTelemetry?.trackTestConnection({
        success: false,
        host: request.host,
        port: request.port,
        tls: request.tls ?? false,
        error: errorMsg,
      });

      return {
        success: false,
        error: errorMsg,
      };
    }
  }

  list(options: { includeRetired?: boolean } = {}): ConnectionStatus[] {
    const result: ConnectionStatus[] = [];

    for (const [id, config] of this.configs.entries()) {
      if (!options.includeRetired && isRetiredAuto(config)) continue;
      const connection = this.connections.get(id);
      const isConnected = connection?.isConnected() ?? false;

      let capabilities: ConnectionStatus['capabilities'];
      if (isConnected && connection) {
        try {
          const caps = connection.getCapabilities();
          capabilities = {
            dbType: caps.dbType,
            version: caps.version,
            supportsCommandLog: caps.hasCommandLog,
            supportsSlotStats: caps.hasSlotStats,
            clusterEnabled: caps.clusterEnabled,
            isSentinel: caps.isSentinel,
            isProxy: caps.isProxy,
          };
        } catch {
          // Capabilities unavailable
        }
      }
      const managedBy = this.zoneMapOwner(config).managedBy;
      const inheritedMemoryLimit = this.inheritedMemoryLimit(config);

      result.push({
        id: config.id,
        name: config.name,
        host: config.host,
        port: config.port,
        username: config.username,
        dbIndex: config.dbIndex,
        tls: config.tls,
        tlsConfig: tlsConfigStatus(config.tlsConfig),
        authMode: config.authMode,
        authenticatedUser: isConnected ? connection?.getAuthenticatedUser?.() : undefined,
        sshTunnel: config.sshTunnel
          ? {
              enabled: config.sshTunnel.enabled,
              host: config.sshTunnel.host,
              port: config.sshTunnel.port,
              username: config.sshTunnel.username,
              authMethod: config.sshTunnel.authMethod,
              keySource: config.sshTunnel.keySource,
              hostKeyPinned: !!config.sshTunnel.hostKeyFingerprint,
            }
          : undefined,
        isDefault: config.isDefault,
        createdAt: config.createdAt,
        updatedAt: config.updatedAt,
        isConnected,
        capabilities,
        runtimeCapabilities: this.runtimeCapabilityTracker.getCapabilities(config.id),
        credentialStatus: config.credentialStatus,
        credentialError: config.credentialError,
        connectionType: config.host === 'agent' ? 'agent' : (config.connectionType ?? 'direct'),
        readOnly: config.readOnly,
        dialsDataNodes: dialsDataNodes(this.zoneMapOwner(config)),
        autoRegisterNodes: config.autoRegisterNodes,
        membership: config.membership,
        nodeAvailabilityZones: this.zoneMapOwner(config).nodeAvailabilityZones,
        ...(managedBy ? { managedBy } : {}),
        ...(config.memoryLimitBytes ? { memoryLimitBytes: config.memoryLimitBytes } : {}),
        ...(inheritedMemoryLimit ? { inheritedMemoryLimit } : {}),
        ...(config.agentIdentity ? { agentIdentity: config.agentIdentity } : {}),
      });
    }

    return result;
  }

  private withLiveTopology(id: string, config: DatabaseConnectionConfig): DatabaseConnectionConfig {
    const live = this.configs.get(id);
    if (!live) {
      return config;
    }
    return {
      ...config,
      membership: live.membership,
      autoRegisterNodes: live.autoRegisterNodes,
      nodeAvailabilityZones: live.nodeAvailabilityZones,
      managedBy: live.managedBy,
      memoryLimitBytes: live.memoryLimitBytes,
    };
  }

  async reconnect(id: string): Promise<void> {
    let config = this.configs.get(id);
    if (!config) {
      throw new NotFoundException(
        `Connection '${id}' not found. Use GET /connections to list available connections.`
      );
    }

    // If previous decryption failed, re-fetch from storage and try again
    // This allows recovery after fixing ENCRYPTION_KEY
    if (config.credentialStatus === 'decryption_failed') {
      this.logger.log(`Re-attempting decryption for ${config.name} after previous failure...`);
      const storedConfigs = await this.storage.getConnections();
      const storedConfig = storedConfigs.find(c => c.id === id);

      if (storedConfig) {
        config = this.withLiveTopology(id, await this.syncWithEnvironment(this.decryptConfig(storedConfig)));
        if (config.credentialStatus === 'decryption_failed') {
          // Still failing - update in-memory config with latest error and bail
          this.configs.set(id, this.withLiveTopology(id, config));
          throw new Error(`Credential decryption still failing: ${config.credentialError}`);
        }
        // Decryption succeeded this time - continue with connection attempt
        this.logger.log(`Decryption succeeded for ${config.name}`);
      }
    }

    // Create and connect new adapter BEFORE disconnecting old one
    // This prevents leaving connection in broken state if new connection fails
    const newAdapter = this.createAdapter(config);

    try {
      if (config.membership) {
        await connectWithin(newAdapter, CHILD_CONNECT_TIMEOUT_MS);
      } else {
        await newAdapter.connect();
      }

      // Only disconnect old adapter after new one successfully connects.
      // Disconnect unconditionally (not just when isConnected): the old adapter
      // may still hold an open SSH tunnel even with a down client, and the new
      // adapter uses its own tunnel key so this cannot affect it.
      const oldAdapter = this.connections.get(id);
      if (oldAdapter) {
        await oldAdapter.disconnect().catch((err) => {
          this.logger.warn(`Failed to disconnect old adapter for ${id}: ${err instanceof Error ? err.message : err}`);
        });
      }

      this.connections.set(id, newAdapter);
      this.runtimeCapabilityTracker.resetConnection(id);

      const current = this.withLiveTopology(id, config);

      // Trust-on-first-use: persist a newly-learned SSH host key.
      if (this.captureLearnedHostKey(current, newAdapter)) {
        await this.persistLearnedHostKey(current);
      }

      // Update credential status to valid after successful reconnection. The managing operator
      // is taken as stored now: it can be set while the reconnect runs.
      this.configs.set(id, {
        ...this.withLiveTopology(id, current),
        managedBy: this.configs.get(id)?.managedBy,
        credentialStatus: 'valid',
        credentialError: undefined,
      });

      this.logger.log(`Reconnected: ${config.name} (${config.host}:${config.port})`);
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      const isAuthError = this.isAuthenticationError(errorMsg);

      // Update credential status on failure
      this.configs.set(id, {
        ...this.withLiveTopology(id, config),
        credentialStatus: isAuthError ? 'invalid' : config.credentialStatus,
        credentialError: isAuthError ? errorMsg : config.credentialError,
      });

      throw error;
    }
  }

  async registerAgentConnection(
    id: string,
    name: string,
    adapter: DatabasePort,
    options: { serverless?: boolean; readOnly?: boolean; identity?: AgentIdentity } = {},
  ): Promise<void> {
    const now = Date.now();
    const config: DatabaseConnectionConfig = {
      id,
      name,
      host: 'agent',
      port: 0,
      isDefault: false,
      createdAt: now,
      updatedAt: now,
      credentialStatus: 'valid',
      ...(options.readOnly === true ? { readOnly: true } : {}),
      ...(options.identity ? { agentIdentity: options.identity } : {}),
    };

    this.connections.set(id, adapter);
    this.configs.set(id, config);
    this.resetSessionState(id);
    if (options.serverless === true) {
      this.serverlessAgentIds.add(id);
    } else {
      this.serverlessAgentIds.delete(id);
    }

    // If no default connection, make this the default
    if (!this.defaultId) {
      this.defaultId = id;
    }

    this.logger.log(`Registered agent connection: ${name} (${id})`);
  }

  isServerlessAgentConnection(id: string): boolean {
    return this.serverlessAgentIds.has(id);
  }

  removeAgentConnection(id: string): void {
    this.connections.delete(id);
    this.configs.delete(id);
    this.resetSessionState(id);

    if (this.defaultId === id) {
      const remaining = Array.from(this.configs.keys());
      this.defaultId = remaining.length > 0 ? remaining[0] : null;
    }

    this.logger.log(`Removed agent connection: ${id}`);
  }

  private resetSessionState(id: string): void {
    this.foreignMemoryLimits.delete(id);
    this.serverlessAgentIds.delete(id);
    this.observedNodeIds.delete(id);
    this.outsideCluster.delete(id);
    this.runtimeCapabilityTracker.removeConnection(id);
  }

  getStartupConnectionErrors(): Array<{ name: string; host: string; port: number; error: string }> {
    return this.startupConnectionErrors;
  }

  getAutoRegisterNodesDefault(): boolean {
    return isTrueFlag(this.configService.get<string>('CLUSTER_AUTO_REGISTER_NODES'));
  }

  getAutoRegisterSentinelNodesDefault(): boolean {
    return isTrueFlag(this.configService.get<string>('SENTINEL_AUTO_REGISTER_NODES'));
  }

  isEnvDefault(id: string): boolean {
    return id === ENV_DEFAULT_ID;
  }

  /**
   * True when `id` is a registered connection that `list()` would return: not
   * deleted and not a retired auto-registered member. Unlike getConfig, an
   * empty id never resolves to the default connection.
   */
  isListed(id: string): boolean {
    const config = this.configs.get(id);
    return config !== undefined && !isRetiredAuto(config);
  }

  isRegisteredClient(id: string, client: DatabasePort): boolean {
    return this.connections.get(id) === client;
  }

  noteObservedNodeId(id: string, nodeId: string | undefined): void {
    if (nodeId) {
      this.observedNodeIds.set(id, nodeId);
    } else {
      this.observedNodeIds.delete(id);
    }
  }

  getObservedNodeId(id: string): string | undefined {
    return this.observedNodeIds.get(id);
  }

  noteOutsideCluster(id: string, outside: boolean): void {
    if (outside) {
      this.outsideCluster.add(id);
    } else {
      this.outsideCluster.delete(id);
    }
  }

  isOutsideCluster(id: string): boolean {
    return this.outsideCluster.has(id);
  }

  findIdObservingNode(nodeId: string): string | null {
    for (const [id, observed] of this.observedNodeIds) {
      if (observed === nodeId && this.isListed(id)) return id;
    }
    return null;
  }

  /** True when `id` was registered automatically from a cluster or Sentinel seed. */
  isAutoRegistered(id: string): boolean {
    return this.configs.get(id)?.membership?.origin === 'auto';
  }

  findIdByHostPort(host: string, port: number): string | null {
    for (const [id, config] of this.configs.entries()) {
      if (isRetiredAuto(config)) continue;
      if (sameHost(config.host, host) && config.port === port) {
        return id;
      }
    }
    return null;
  }

  findByHostPort(host: string, port: number): { id: string; connectionType: DatabaseConnectionType } | null {
    let directId: string | null = null;
    for (const [id, config] of this.configs.entries()) {
      if (isRetiredAuto(config)) continue;
      if (!sameHost(config.host, host) || config.port !== port) continue;
      if (config.connectionType === 'external') return { id, connectionType: 'external' };
      directId ??= id;
    }
    return directId ? { id: directId, connectionType: 'direct' } : null;
  }

  findConfigByHostPort(host: string, port: number): DatabaseConnectionConfig | null {
    for (const config of this.configs.values()) {
      if (isRetiredAuto(config)) continue;
      if (sameHost(config.host, host) && config.port === port) return config;
    }
    return null;
  }

  listMembers(seedId: string): DatabaseConnectionConfig[] {
    return Array.from(this.configs.values()).filter((config) => config.membership?.seedId === seedId);
  }

  async withSeedLock<T>(seedId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.seedLocks.get(seedId) ?? Promise.resolve();
    const run = previous.then(fn);
    const tail = run.catch(() => undefined);
    this.seedLocks.set(seedId, tail);
    try {
      return await run;
    } finally {
      if (this.seedLocks.get(seedId) === tail) this.seedLocks.delete(seedId);
    }
  }

  sentinelDataNodeCredentials(seedId: string): { username?: string; password?: string } | null {
    const seed = this.configs.get(seedId);
    if (!seed || seed.membership || seed.sshTunnel?.enabled) return null;
    if (!dialsDataNodes(seed)) return null;
    if (seed.credentialStatus === 'decryption_failed' || seed.nodePasswordEncrypted) return null;
    if (seed.nodeUsername === undefined && seed.nodePassword === undefined) return null;
    // The Sentinel's own credentials are never sent to an address it reports. For the
    // connection from the environment, an unset DB_NODE_USERNAME was filled from DB_USERNAME
    // when DB_NODE_PASSWORD is set; the password is never filled from DB_PASSWORD.
    return { username: seed.nodeUsername, password: seed.nodePassword };
  }

  async addManagedChild(seedId: string, node: DesiredNode): Promise<string> {
    const seed = this.configs.get(seedId);
    if (!seed) {
      throw new NotFoundException(`Connection '${seedId}' not found.`);
    }
    const now = Date.now();
    const config: DatabaseConnectionConfig = {
      id: randomUUID(),
      name: `${seed.name} · ${node.host}:${node.port}`,
      host: node.host,
      port: node.port,
      ...dataNodeCredentialsOf(seed),
      dbIndex: 0,
      tls: seed.tls,
      // Discovered nodes sit behind the same PKI as the seed: reuse its CA and
      // client certificate, and keep certificate-only auth if that is how the
      // seed authenticates.
      tlsConfig: seed.tlsConfig,
      authMode: seed.authMode,
      connectionType: 'direct',
      isDefault: false,
      createdAt: now,
      updatedAt: now,
      membership: { seedId, origin: 'auto', ...membershipFields(node) },
    };
    const adapter = this.createAdapter(config);
    let credentialStatus: CredentialStatus = 'valid';
    let credentialError: string | undefined;
    try {
      await connectWithin(adapter, CHILD_CONNECT_TIMEOUT_MS);
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      const isAuthError = this.isAuthenticationError(errorMsg);
      credentialStatus = isAuthError ? 'invalid' : 'unknown';
      credentialError = isAuthError ? errorMsg : undefined;
      this.logger.warn(`Auto-registered ${config.name} but could not connect: ${errorMsg}${certificateHint(errorMsg, node)}`);
    }
    try {
      if (this.secretsAreMemoryOnly(seed)) {
        // The seed's password and TLS material came from the environment with
        // no cipher available; the child inherits them and would be written in
        // plaintext. Keep it in memory only; it is rediscovered (and then
        // persisted encrypted) on the next boot with ENCRYPTION_KEY.
        this.memoryOnlySecrets.add(config.id);
        this.logger.warn(`${config.name}: auto-registered in memory only (ENCRYPTION_KEY is not set; inherited secrets are not written)`);
      } else {
        await this.storage.saveConnection(this.encryptConfig(config));
      }
      this.configs.set(config.id, { ...config, credentialStatus, credentialError });
      this.connections.set(config.id, adapter);
    } catch (error) {
      this.configs.delete(config.id);
      this.connections.delete(config.id);
      await adapter.disconnect().catch(() => { });
      this.logger.error(`Failed to persist auto-registered node ${config.name}: ${error instanceof Error ? error.message : error}`);
      throw error;
    }
    this.logger.log(`Auto-registered ${node.source} node ${config.name}`);
    return config.id;
  }

  async addNodeConnection(sourceId: string, node: { host: string; port: number }): Promise<string> {
    const source = this.configs.get(sourceId);
    if (!source) {
      throw new NotFoundException(`Connection '${sourceId}' not found.`);
    }
    const now = Date.now();
    const config: DatabaseConnectionConfig = {
      id: randomUUID(),
      name: `${source.name} · ${node.host}:${node.port}`,
      host: node.host,
      port: node.port,
      ...dataNodeCredentialsOf(source),
      dbIndex: 0,
      tls: source.tls,
      tlsConfig: source.tlsConfig,
      authMode: source.authMode,
      connectionType: 'direct',
      autoRegisterNodes: false,
      isDefault: false,
      createdAt: now,
      updatedAt: now,
    };
    const adapter = this.createAdapter(config);
    try {
      await connectWithin(adapter, CHILD_CONNECT_TIMEOUT_MS);
    } catch (error) {
      await adapter.disconnect().catch(() => { });
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      throw new Error(`Could not connect to ${node.host}:${node.port}: ${errorMsg}`);
    }
    try {
      if (this.secretsAreMemoryOnly(source)) {
        this.memoryOnlySecrets.add(config.id);
        this.logger.warn(`${config.name}: connected in memory only (ENCRYPTION_KEY is not set; inherited secrets are not written)`);
      } else {
        await this.storage.saveConnection(this.encryptConfig(config));
      }
      this.configs.set(config.id, { ...config, credentialStatus: 'valid' });
      this.connections.set(config.id, adapter);
    } catch (error) {
      this.memoryOnlySecrets.delete(config.id);
      this.configs.delete(config.id);
      this.connections.delete(config.id);
      await adapter.disconnect().catch(() => { });
      this.logger.error(`Failed to persist node connection ${config.name}: ${error instanceof Error ? error.message : error}`);
      throw error;
    }
    this.discoveredInstances?.forget(config.host, config.port);
    this.logger.log(`Connected cluster node ${config.name}`);
    return config.id;
  }

  async adoptChild(id: string, seedId: string, node: DesiredNode): Promise<void> {
    await this.setMembership(id, { seedId, origin: 'adopted', ...membershipFields(node) });
    // The adopted connection keeps its configured dbIndex: whether SELECT on a
    // non-zero db is legal on a cluster node depends on the server (illegal
    // before Valkey 9, legal on Valkey 9 multi-db clusters), so the connect
    // path decides at runtime — a rejected SELECT falls back to db0 with a
    // warning instead of this registry guessing and clobbering the config.
  }

  async refreshChild(id: string, node: DesiredNode): Promise<void> {
    const previous = this.requireMembership(id);
    if (this.observedNodeIds.get(id) !== node.nodeId) this.observedNodeIds.delete(id);
    const { seedId, origin, retiredAt, hostname } = previous;
    const membershipOf = (target: DesiredNode): TopologyMembership => ({
      seedId,
      origin,
      ...membershipFields(target),
      ...(retiredAt !== undefined ? { retiredAt } : {}),
    });
    const config = this.configs.get(id);
    if (hostname === node.hostname || origin !== 'auto' || retiredAt !== undefined || !config?.tls) {
      await this.setMembership(id, membershipOf(node));
      return;
    }
    this.publishMembership(id, membershipOf(node));
    let reconnected = true;
    try {
      await this.reconnect(id);
    } catch (err) {
      reconnected = false;
      this.logger.warn(`Could not reconnect ${config.name} after its hostname changed: ${err instanceof Error ? err.message : err}`);
    }
    this.publishMembership(id, previous);
    await this.setMembership(id, membershipOf(reconnected ? node : { ...node, hostname }));
  }

  async retireChild(id: string): Promise<void> {
    const membership = this.requireMembership(id);
    this.observedNodeIds.delete(id);
    if (membership.origin === 'auto') {
      const adapter = this.connections.get(id);
      try {
        if (adapter) await disconnectWithin(adapter, CHILD_CONNECT_TIMEOUT_MS);
      } catch (err) {
        this.logger.warn(`Failed to disconnect ${id} on retire: ${err instanceof Error ? err.message : err}`);
      }
    }
    await this.setMembership(id, { ...membership, retiredAt: Date.now() });
    if (this.defaultId === id) {
      const fallbackId = this.pickDefaultCandidate();
      if (fallbackId) await this.setDefault(fallbackId);
    }
  }

  async reactivateChild(id: string, node: DesiredNode): Promise<void> {
    const membership = this.requireMembership(id);
    this.observedNodeIds.delete(id);
    const config = this.configs.get(id)!;
    if (membership.origin === 'auto') {
      const adapter = this.createAdapter({ ...config, membership: { ...membership, hostname: node.hostname } });
      try {
        await connectWithin(adapter, CHILD_CONNECT_TIMEOUT_MS);
      } catch (err) {
        this.logger.warn(`Reactivated ${config.name} but could not connect: ${err instanceof Error ? err.message : err}`);
      }
      if (!this.configs.has(id)) {
        await adapter.disconnect().catch(() => { });
        return;
      }
      this.connections.set(id, adapter);
      this.runtimeCapabilityTracker.resetConnection(id);
    }
    await this.setMembership(id, { seedId: membership.seedId, origin: membership.origin, ...membershipFields(node) });
  }

  async removeChild(id: string): Promise<void> {
    this.requireMembership(id);
    await this.removeOne(id);
  }

  async setAutoRegister(id: string, value: boolean | null): Promise<void> {
    await this.withSeedLock(id, async () => {
      const config = this.configs.get(id);
      if (!config) {
        throw new NotFoundException(`Connection '${id}' not found.`);
      }
      if (config.membership || config.connectionType === 'external' || config.host === 'agent') {
        throw new Error('Auto-registration can only be set on a seed connection');
      }
      const autoRegisterNodes = value === null ? undefined : value;
      this.configs.set(id, { ...config, autoRegisterNodes });
      await this.storage.updateConnection(id, { autoRegisterNodes });
    });
  }

  getNodeAvailabilityZones(id?: string): NodeAvailabilityZones | undefined {
    const config = this.getConfig(id);
    return config ? this.zoneMapOwner(config).nodeAvailabilityZones : undefined;
  }

  async setNodeAvailabilityZones(id: string, value: unknown): Promise<void> {
    const requested = this.configs.get(id);
    if (!requested) {
      throw new NotFoundException(`Connection '${id}' not found.`);
    }
    const result = normalizeNodeAvailabilityZones(value);
    if (!result.ok) {
      throw new BadRequestException(result.error);
    }
    const nodeAvailabilityZones = result.zones;
    const requestedOwner = this.zoneMapOwner(requested);
    if (requestedOwner.connectionType === 'external' || requestedOwner.host === 'agent') {
      throw new BadRequestException('Availability zones can only be set on a direct connection');
    }
    const ownerId = requestedOwner.id;
    await this.withSeedLock(ownerId, async () => {
      if (!this.configs.has(id)) {
        throw new NotFoundException(`Connection '${id}' not found.`);
      }
      if (!this.configs.has(ownerId)) {
        throw new NotFoundException(`Connection '${ownerId}' not found.`);
      }
      await this.storage.updateConnection(ownerId, { nodeAvailabilityZones });
      const owner = this.configs.get(ownerId);
      if (owner) {
        this.configs.set(ownerId, { ...owner, nodeAvailabilityZones });
      }
    });
  }

  getManagedBy(id?: string): ConnectionManagedBy | undefined {
    const config = this.getConfig(id);
    return config ? this.zoneMapOwner(config).managedBy : undefined;
  }

  async setManagedBy(id: string, value: unknown | null): Promise<void> {
    const requested = this.configs.get(id);
    if (!requested) {
      throw new NotFoundException(`Connection '${id}' not found.`);
    }
    let managedBy: ConnectionManagedBy | undefined;
    if (value !== null && value !== undefined) {
      const result = normalizeManagedBy(value);
      if (!result.ok) {
        throw new BadRequestException(result.error);
      }
      managedBy = result.managedBy;
    }
    const requestedOwner = this.zoneMapOwner(requested);
    if (requestedOwner.connectionType === 'external' || requestedOwner.host === 'agent') {
      throw new BadRequestException('The managing operator can only be set on a direct connection');
    }
    const ownerId = requestedOwner.id;
    await this.withSeedLock(ownerId, async () => {
      if (!this.configs.has(id)) {
        throw new NotFoundException(`Connection '${id}' not found.`);
      }
      if (!this.configs.has(ownerId)) {
        throw new NotFoundException(`Connection '${ownerId}' not found.`);
      }
      await this.storage.updateConnection(ownerId, { managedBy });
      const owner = this.configs.get(ownerId);
      if (owner) {
        this.configs.set(ownerId, { ...owner, managedBy });
      }
    });
  }

  /**
   * Sets the memory the connection's node may use before it is killed (its container limit);
   * null clears it. Kept on the connection itself: a member with none takes its seed's. An
   * agent connection has no stored row, so it takes none.
   */
  async setMemoryLimit(id: string, value: unknown | null): Promise<void> {
    const requested = this.configs.get(id);
    if (!requested) {
      throw new NotFoundException(`Connection '${id}' not found.`);
    }
    if (requested.host === 'agent') {
      throw new BadRequestException('A memory limit cannot be stored for an agent connection');
    }
    let memoryLimitBytes: number | undefined;
    if (value !== null && value !== undefined) {
      const bytes = typeof value === 'number' ? normalizeMemoryLimitBytes(value) : null;
      if (bytes === null) {
        throw new BadRequestException(
          `The memory limit must be a whole number of bytes from ${MEMORY_LIMIT_MIN_BYTES} (1 MiB) to ${MEMORY_LIMIT_MAX_BYTES} (64 TiB)`,
        );
      }
      memoryLimitBytes = bytes;
    }
    // The seed's lock, which removing a member and reconciling the topology hold.
    await this.withSeedLock(this.zoneMapOwner(requested).id, async () => {
      if (!this.configs.has(id)) {
        throw new NotFoundException(`Connection '${id}' not found.`);
      }
      await this.storage.updateConnection(id, { memoryLimitBytes });
      const config = this.configs.get(id);
      if (config) {
        this.configs.set(id, { ...config, memoryLimitBytes });
      }
    });
  }

  /** Adds a platform that knows the memory limit of the nodes it runs; asked in the order added. */
  registerMemoryLimitSource(source: MemoryLimitSource): void {
    this.memoryLimitSources.push(source);
  }

  /**
   * The memory limit known for the node at `nodeAddr`, read through this connection, before
   * the host's RAM is considered: the setting of the connection registered for that node, else
   * its seed's, else DB_MEMORY_LIMIT_BYTES when one of the two is the connection from the
   * environment; else the same of the seed of the reading connection; else what the
   * connection's agent or a platform reports. A member's own setting counts for its own node only. Null when none is known.
   */
  knownMemoryLimit(id: string, nodeAddr: string, nodeId?: string): KnownMemoryLimit | null {
    const reader = this.configs.get(id);
    if (!reader) return null;
    const explicit = this.memoryLimitSetting(reader, nodeAddr, nodeId);
    if (explicit) return { bytes: explicit, basis: 'explicit' };
    // The limit of the node's pod, which the agent that reaches it read from Kubernetes.
    const reported = normalizeMemoryLimitBytes(reader.agentIdentity?.memoryLimitBytes);
    if (reported !== null) return { bytes: reported, basis: 'platform' };
    for (const source of this.memoryLimitSources) {
      const bytes = this.platformMemoryLimit(source, id, nodeAddr);
      if (bytes !== null) return { bytes, basis: 'platform' };
    }
    return null;
  }

  /**
   * Drops a limit a platform reported for this node: its server holds more than that, so it is
   * the limit of another container, such as a TCP proxy in front of it. For as long as the
   * platform reports the same one.
   */
  rejectPlatformMemoryLimit(id: string, nodeAddr: string, bytes: number): void {
    const rejected = this.foreignMemoryLimits.get(id) ?? new Map<string, number>();
    rejected.set(nodeAddr.toLowerCase(), bytes);
    this.foreignMemoryLimits.set(id, rejected);
  }

  // A platform that fails has no answer: it must not break the poll or the connection list.
  private platformMemoryLimit(
    source: MemoryLimitSource,
    id: string,
    nodeAddr: string,
  ): number | null {
    try {
      const bytes = normalizeMemoryLimitBytes(source.limitBytes(id, nodeAddr));
      const rejected = this.foreignMemoryLimits.get(id);
      const rejectedBytes = rejected?.get(nodeAddr.toLowerCase());
      if (bytes === null || rejectedBytes === undefined) return bytes;
      if (bytes === rejectedBytes) return null;
      // Another limit is another container, or this one was resized.
      rejected?.delete(nodeAddr.toLowerCase());
      return bytes;
    } catch (err) {
      this.logger.debug(
        `No platform memory limit for ${nodeAddr}: ${err instanceof Error ? err.message : err}`,
      );
      return null;
    }
  }

  // The limit the connection's own node is judged by while the connection has none set, and
  // where that comes from, so that the UI shows it before it is overridden.
  private inheritedMemoryLimit(config: DatabaseConnectionConfig): InheritedMemoryLimit | null {
    if (config.memoryLimitBytes) return null;
    const known = this.knownMemoryLimit(config.id, `${config.host}:${config.port}`);
    if (!known) return null;
    if (known.basis === 'platform') return { bytes: known.bytes, source: 'platform' };
    const fromSeed = this.zoneMapOwner(config).memoryLimitBytes !== undefined;
    return { bytes: known.bytes, source: fromSeed ? 'seed' : 'environment' };
  }

  private memoryLimitSetting(
    reader: DatabaseConnectionConfig,
    nodeAddr: string,
    nodeId?: string,
  ): number | undefined {
    const ownNode = !nodeAddr || sameHost(nodeAddr, `${reader.host}:${reader.port}`);
    const node = ownNode ? reader : this.registeredForNode(nodeAddr, nodeId);
    const readerSeed = this.zoneMapOwner(reader);
    const nodeSeed = node && this.zoneMapOwner(node);
    return (
      node?.memoryLimitBytes ??
      nodeSeed?.memoryLimitBytes ??
      this.envMemoryLimit(node, nodeSeed) ??
      readerSeed.memoryLimitBytes ??
      this.envMemoryLimit(readerSeed)
    );
  }

  // DB_MEMORY_LIMIT_BYTES, when one of these is the connection from the environment.
  private envMemoryLimit(
    ...configs: (DatabaseConnectionConfig | undefined)[]
  ): number | undefined {
    return configs.some((config) => config?.id === ENV_DEFAULT_ID) && process.env.DB_HOST
      ? this.configService.get('database')?.memoryLimitBytes
      : undefined;
  }

  // The listed connection of the node at this address or, in a cluster, with this node id,
  // connected or not. Of several, one that has a memory limit. An address behind an SSH tunnel
  // is one of another network, where another node can have it.
  private registeredForNode(
    nodeAddr: string,
    nodeId?: string,
  ): DatabaseConnectionConfig | undefined {
    const matches = [...this.configs.values()].filter(
      (config) =>
        !isRetiredAuto(config) &&
        ((!config.sshTunnel?.enabled && sameHost(nodeAddr, `${config.host}:${config.port}`)) ||
          (!!nodeId &&
            ((config.membership?.source === 'cluster' && config.membership.nodeId === nodeId) ||
              this.observedNodeIds.get(config.id) === nodeId))),
    );
    return matches.find((config) => config.memoryLimitBytes) ?? matches[0];
  }

  private zoneMapOwner(config: DatabaseConnectionConfig): DatabaseConnectionConfig {
    const seedId = config.membership?.seedId;
    return (seedId && this.configs.get(seedId)) || config;
  }

  private pickDefaultCandidate(): string | null {
    for (const config of this.configs.values()) {
      if (isDefaultCandidate(config)) return config.id;
    }
    return null;
  }

  private requireMembership(id: string): TopologyMembership {
    const membership = this.configs.get(id)?.membership;
    if (!membership) {
      throw new NotFoundException(`Connection '${id}' is not a cluster member.`);
    }
    return membership;
  }

  private async setMembership(id: string, membership: TopologyMembership | undefined): Promise<void> {
    if (!this.configs.has(id)) {
      throw new NotFoundException(`Connection '${id}' not found.`);
    }
    await this.storage.updateConnection(id, { membership });
    this.publishMembership(id, membership);
  }

  private publishMembership(id: string, membership: TopologyMembership | undefined): void {
    const config = this.configs.get(id);
    if (config) {
      this.configs.set(id, { ...config, membership });
    }
  }
}
