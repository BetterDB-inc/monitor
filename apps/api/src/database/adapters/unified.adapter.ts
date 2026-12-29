import Valkey, { type RedisOptions } from 'iovalkey';
import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import {
  DatabasePort,
  DatabaseCapabilities,
} from '../../common/interfaces/database-port.interface';
import { InfoParser } from '../parsers/info.parser';
import {
  foldProxyShards,
  isProxyServer,
  PROXY_DEFAULT_INFO_SECTIONS,
  PROXY_SHARD_SECTIONS,
} from '../parsers/proxy-info.parser';
import { DIFFERS_BETWEEN_NODES, isNotSameError, proxyConfigKeys } from './proxy-config-keys';
import { MetricsParser } from '../parsers/metrics.parser';
import { parseKeyspaceDatabases, type KeyspaceDatabase } from '../parsers/keyspace-databases';
import { CLUSTER_TOTAL_SLOTS } from '../../common/constants/cluster.constants';
import { isBetterDbClientName } from '../../common/utils/own-clients';
import {
  InfoResponse,
  SlowLogEntry,
  CommandLogEntry,
  CommandLogType,
  LatencyEvent,
  LatencyHistoryEntry,
  LatencyHistogram,
  MemoryStats,
  ClientInfo,
  ClientFilters,
  AclLogEntry,
  RoleInfo,
  ReplicaInfo,
  ClusterNode,
  ClusterShard,
  SlotStats,
  ConfigGetResponse,
  VectorIndexInfo,
  VectorSearchResult,
  TextSearchResult,
  ProfileResult,
  SentinelNodeInfo,
} from '../../common/types/metrics.types';
import {
  parseVectorIndexInfo,
  parseVectorSearchResponse,
  parseTextSearchResponse,
  parseSearchConfig,
  parseProfileResponse,
  sanitizeFilter,
  FIELD_NAME_RE,
  INDEX_NAME_RE,
} from '../parsers/vector-index.parser';
import type {
  KeyAnalyticsOptions,
  KeyAnalyticsResult,
  KeyDetail,
  KeyPatternData,
} from '@betterdb/shared';
import { extractPattern, pruneKeyDetails, supportsClusterSlotStats, KEY_DETAILS_PRUNE_AT, STALE_KEY_IDLE_SECONDS } from '@betterdb/shared';

import type { SshTunnelConfig } from '@betterdb/shared';
import { SshTunnelService } from '../ssh/ssh-tunnel.service';
import { tlsIdentityOptions } from './tls-servername';
import { assertAuthConfig, assertUsableTlsMaterial, clientCredentials, resolveTlsMaterial, tlsMaterialFingerprint, type TlsMaterialOptions } from './tls-material';
import { withTimeout } from '../../common/utils/with-timeout';
import { noteKeyScanEnd, noteKeyScanStart } from '../../common/utils/key-scan-activity';
import { isServingPrimary, openNodeReader } from '../../session-explorer/primary-nodes';
import type { ConnectionOptions } from 'tls';
import type { DatabaseAuthMode, TlsConfig } from '@betterdb/shared';

// OBJECT IDLETIME is rejected under an LFU maxmemory-policy and OBJECT FREQ
// under any other; both errors name the LFU policy.
function isLfuPolicyMismatch(error: Error | null | undefined): boolean {
  return !!error && /LFU maxmemory policy/i.test(error.message);
}

const SIZE_COMMAND_BY_TYPE = new Map<string, string>([
  ['string', 'STRLEN'],
  ['list', 'LLEN'],
  ['hash', 'HLEN'],
  ['set', 'SCARD'],
  ['zset', 'ZCARD'],
  ['stream', 'XLEN'],
]);

export interface UnifiedDatabaseAdapterConfig {
  host: string;
  port: number;
  /** ACL username; ignored (no AUTH sent) when `authMode` is `certificate`. */
  username?: string;
  password?: string;
  connectionName?: string;
  /** Logical database index the clients SELECT on connect (defaults to 0). */
  dbIndex?: number;
  tls?: boolean;
  /** Hostname the TLS certificate is verified against when `host` is a bare IP. */
  tlsServername?: string;
  /** Custom CA and client certificate material (secrets already decrypted); used when `tls` is on. */
  tlsConfig?: TlsConfig;
  /** `password` (default) sends AUTH; `certificate` sends none and relies on the client cert. */
  authMode?: DatabaseAuthMode;
  /** Optional SSH tunnel used to reach the database (secrets already decrypted). */
  sshTunnel?: SshTunnelConfig;
  /** Tunnel manager; required when sshTunnel is enabled. */
  sshTunnelService?: SshTunnelService;
  /** Stable id used to key the tunnel (defaults to a generated id). */
  connectionId?: string;
}

export const QUIT_TIMEOUT_MS = 2_000;
// Upper bound on the best-effort ACL WHOAMI probe after connect. The client
// has no commandTimeout, so without this a server that stops answering after
// capability detection would leave connect() (and every Test Connection) hung.
export const WHOAMI_TIMEOUT_MS = 5_000;

/**
 * How often, at most, file-sourced TLS material is stat-checked for changes when
 * a new socket is opened. Keeps rotation pickup near-immediate without a file
 * read per key-analytics scratch client.
 */
export const TLS_MATERIAL_RECHECK_MS = 5_000;

// Minimum per-database share of the key-analytics sample budget (capped at the
// database's own key count), so a small database next to a huge sibling still
// gets a representative sample. See collectKeyAnalytics.
export const MIN_DB_SAMPLE_SIZE = 100;

// How many cluster primaries a whole-cluster key-analytics scan connects to and
// reads at once. A cluster of hundreds of shards is walked in batches, each
// batch's connections opened for it and closed after it.
export const CLUSTER_KEY_SCAN_CONCURRENCY = 4;

// Deadline for one command on a key-analytics scan connection. Without one, a
// connection that stops answering would hold the collection open for good.
export const KEY_SCAN_COMMAND_TIMEOUT_MS = 60_000;

// GRAPH.MEMORY USAGE costs ~1 ms of FalkorDB worker time per MB of graph
// (~95 ms for a 90 MB graph), so each key-analytics collection runs at most
// GRAPH_MEMORY_PROBES_PER_SCAN of them and reuses a result for
// GRAPH_MEMORY_TTL_MS. Graphs over the budget fall back to their last result,
// kept until GRAPH_MEMORY_MAX_AGE_MS. See probeGraphKey.
export const GRAPH_MEMORY_PROBES_PER_SCAN = 20;
export const GRAPH_MEMORY_TTL_MS = 60 * 60 * 1000;
export const GRAPH_MEMORY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// Keys probed per round trip by a key-analytics scan (four commands each).
export const KEY_PROBE_PIPELINE_KEYS = 100;

type PipelineResult = [Error | null, unknown] | undefined;

interface KeyProbe {
  mem: PipelineResult;
  object: PipelineResult;
  ttl: PipelineResult;
  size: PipelineResult;
}

class KeyScanTimeoutError extends Error {}

async function rawRunId(client: Valkey): Promise<unknown> {
  const server = InfoParser.parse(await client.info('server')).server as
    | Record<string, unknown>
    | undefined;
  return server?.run_id;
}

// Deadline for reading the cluster topology before a whole-cluster key scan.
const KEY_SCAN_TOPOLOGY_TIMEOUT_MS = 10_000;

// A command that times out inside a pipeline does not reject exec(): it comes
// back as that command's error and the client stays ready. Against a node that
// stopped answering, every further key would wait out the deadline again, so
// the first timeout ends the scan of that database.
function abortOnCommandTimeout(results: ReadonlyArray<[Error | null, unknown]>): void {
  if (results.some(([error]) => error?.message === 'Command timed out')) {
    throw new KeyScanTimeoutError('Key scan stopped: the server did not answer in time');
  }
}

async function closeClient(client: Valkey): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const quit = client.quit().then(
    () => 'quit' as const,
    () => 'failed' as const,
  );
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), QUIT_TIMEOUT_MS);
  });
  try {
    if ((await Promise.race([quit, deadline])) !== 'quit') client.disconnect();
  } finally {
    clearTimeout(timer);
  }
}

export class UnifiedDatabaseAdapter implements DatabasePort {
  private readonly logger = new Logger(UnifiedDatabaseAdapter.name);
  // Backing field is genuinely nullable: a tunnelled adapter has no client
  // until connect() runs, and teardown discards it. Every internal read goes
  // through the `client` getter below, which throws a clear error instead of
  // letting an undefined slip through to a TypeError deep in a query method.
  private _client: Valkey | null = null;
  private get client(): Valkey {
    if (!this._client) {
      throw new Error(
        'Database connection is not established (no active client). ' +
          'The server may be unreachable or its SSH tunnel may be down.',
      );
    }
    return this._client;
  }
  private connected: boolean = false;
  private capabilities: DatabaseCapabilities | null = null;
  // valkey-proxy lists backend INFO per shard (see proxy-info.parser.ts).
  private isProxy = false;
  private readonly config: UnifiedDatabaseAdapterConfig;
  private cliClient: Valkey | null = null;
  private readonly connectionId: string;
  // Unique per adapter instance so two adapters sharing a connectionId (e.g.
  // the old and new adapter during reconnect) never collide on the same tunnel.
  private readonly tunnelKey: string;
  private readonly usesTunnel: boolean;
  private tunnelActive: boolean = false;
  // SHA256 fingerprint the SSH server presented, captured on first connect when
  // no fingerprint was pinned (trust-on-first-use). The registry reads this back
  // after a successful connect to persist it for subsequent verification.
  private observedHostKeyFingerprint?: string;
  // Host/port the Valkey clients actually dial. Rewritten to 127.0.0.1:<localPort>
  // once an SSH tunnel is established.
  private connectHost: string;
  private connectPort: number;
  // Logical database the shared client actually sits on after connect: the
  // configured dbIndex, or 0 when its SELECT was rejected and the connection
  // fell back (see doConnect). Null until a connect has run.
  private activeDbIndex: number | null = null;
  // GRAPH.MEMORY USAGE results by "<db>:<key>", and the fresh probes left in
  // the current key-analytics collection. See probeGraphKey.
  private graphMemoryCache = new Map<string, { bytes: number; measuredAt: number }>();
  private graphMemoryProbesLeft = GRAPH_MEMORY_PROBES_PER_SCAN;
  // Which OBJECT probe the key scan sends; flips when the server's eviction
  // policy rejects the current one (see isLfuPolicyMismatch).
  private keyScanUsesLfu = false;
  // Whether the server accepted CLIENT NO-TOUCH for a key scan; undefined until one asked.
  private keyScanNoTouch: boolean | undefined;
  // Custom CA / client certificate, read at construction and re-read from disk
  // when the files change (see refreshTlsMaterial). A resolution failure is
  // deferred to connect() so it surfaces as a connection error instead of a
  // constructor throw.
  private tlsMaterial: TlsMaterialOptions = {};
  private tlsMaterialFingerprint: string | undefined;
  private tlsMaterialCheckedAt = 0;
  private tlsSetupError: Error | null = null;
  // Last unusable-material error logged, so a reconnect loop warns once per distinct problem.
  private tlsMaterialWarning: string | undefined;
  // ACL user the server reported on the last successful connect (ACL WHOAMI).
  // Lets the UI confirm which identity a client certificate mapped to.
  private authenticatedUser: string | undefined;
  // Bumped on every `ready` of the main client, see getConnectionGeneration().
  private connectionGeneration = 0;

  private createValkeyClient(
    connectionName: string,
    db?: number,
    overrides: RedisOptions = {},
  ): Valkey {
    // In certificate mode both are undefined, so iovalkey sends no AUTH and the
    // server keeps the ACL user derived from the client certificate.
    const { username, password } = clientCredentials(this.config);
    return new Valkey({
      host: this.connectHost,
      port: this.connectPort,
      username,
      password,
      // Logical database the client SELECTs on connect. Defaults to the
      // connection's configured dbIndex; key-analytics scans override it to
      // visit sibling databases discovered via INFO keyspace.
      db: db ?? this.config.dbIndex ?? 0,
      lazyConnect: true,
      enableOfflineQueue: false,
      connectionName,
      // iovalkey does not default the TLS SNI servername from the host, so
      // SNI-routed endpoints (e.g. Traefik HostSNI in front of managed Valkey)
      // would otherwise get the default cert and a non-RESP response
      // ("Protocol error, got 'H'"). Send the hostname as servername unless it
      // is a bare IP, which SNI does not allow. Through a tunnel the socket
      // points at localhost, but the certificate is still for the real host.
      // An auto-registered node reached by IP also accepts a certificate
      // issued for the hostname its cluster announces for it.
      // Custom CA and client certificate (mutual TLS) ride on the same object.
      tls: this.tlsOptions(),
      ...overrides,
    });
  }

  /**
   * The full `tls` option for a new socket: SNI/identity plus the current
   * material, re-read from disk first when the files changed.
   */
  private tlsOptions(): ConnectionOptions | undefined {
    if (!this.config.tls) return undefined;
    this.refreshTlsMaterial();
    return this.composeTlsOptions();
  }

  private composeTlsOptions(): ConnectionOptions | undefined {
    if (!this.config.tls) return undefined;
    return { ...tlsIdentityOptions(this.config.host, this.config.tlsServername), ...this.tlsMaterial };
  }

  /**
   * Load (or reload) the material and remember what was on disk at that moment.
   * Material that does not form a usable pair (files caught mid-rotation) is
   * still adopted: there is nothing better to fall back to, the first
   * handshake fails with the reason logged here instead of an opaque OpenSSL
   * error, and the files are re-read before every reconnect so the connection
   * heals on its own once the pair is complete.
   */
  private loadTlsMaterial(): void {
    // Fingerprint before reading: if the files change between the two, the
    // stored fingerprint is stale and the next refresh re-reads them.
    let fingerprint: string | undefined;
    try {
      fingerprint = this.config.tls ? tlsMaterialFingerprint(this.config.tlsConfig) : undefined;
    } catch {
      fingerprint = undefined;
    }
    const material = this.config.tls ? resolveTlsMaterial(this.config.tlsConfig) : {};
    try {
      assertUsableTlsMaterial(material);
      this.tlsMaterialWarning = undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== this.tlsMaterialWarning) {
        this.logger.warn(`${message}; the files are re-read before each reconnect`);
      }
      this.tlsMaterialWarning = message;
      // Unusable material must not count as current, or a refresh would skip
      // it until the files change again.
      fingerprint = undefined;
    }
    this.tlsMaterial = material;
    this.tlsMaterialFingerprint = fingerprint;
    this.tlsMaterialCheckedAt = Date.now();
  }

  /**
   * Re-read file-sourced material when the files changed on disk, so every new
   * socket presents the current certificate even while the main socket stays
   * up: the main client's reconnects, key-analytics scratch clients, the CLI
   * client, a client rebuilt after a tunnel re-establish, and the per-node
   * clients cluster discovery builds from this client's `options.tls`. The
   * check is a stat-based fingerprint compared at most once per
   * TLS_MATERIAL_RECHECK_MS, so the scratch client per database that key
   * analytics opens does not pay for file reads. `force` (used when iovalkey is
   * about to reconnect) skips the throttle and always re-reads, since a
   * same-size rewrite within one timestamp tick can leave the fingerprint
   * unchanged. A read failure, or material that does not parse
   * as a matching certificate and key (a rotation caught between writing the
   * two files), keeps the previously loaded material rather than breaking a
   * working connection, and leaves the fingerprint stale so the next check
   * retries; the warning is logged once per distinct error. Inline material
   * never changes after construction.
   */
  private refreshTlsMaterial(force = false): void {
    if (!this.config.tls || this.config.tlsConfig?.source !== 'file' || this.tlsSetupError) return;
    const now = Date.now();
    if (!force && now - this.tlsMaterialCheckedAt < TLS_MATERIAL_RECHECK_MS) return;
    this.tlsMaterialCheckedAt = now;
    try {
      const fingerprint = tlsMaterialFingerprint(this.config.tlsConfig);
      const changed = fingerprint !== this.tlsMaterialFingerprint;
      // A reconnect (force) always re-reads: a same-size rewrite within one
      // timestamp tick can leave the stat fingerprint unchanged.
      if (!changed && !force) return;
      const material = resolveTlsMaterial(this.config.tlsConfig);
      assertUsableTlsMaterial(material);
      this.tlsMaterial = material;
      this.tlsMaterialFingerprint = fingerprint;
      // Keep the long-lived clients' options current too: cluster discovery
      // copies the main client's onto per-node clients without going through
      // createValkeyClient, and the cached CLI client reconnects on its own.
      if (this._client) this._client.options.tls = this.composeTlsOptions();
      if (this.cliClient) this.cliClient.options.tls = this.composeTlsOptions();
      if (this.tlsMaterialWarning) this.logger.log('TLS files on disk are usable again');
      this.tlsMaterialWarning = undefined;
      if (changed) this.logger.log('TLS files changed on disk; new sockets present the updated material');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== this.tlsMaterialWarning) this.logger.warn(`Keeping previously loaded TLS files: ${message}`);
      this.tlsMaterialWarning = message;
    }
  }

  /**
   * Retry a TLS setup that failed at construction (for example a secret volume
   * mounted a moment after the API started). A configuration error (certificate
   * mode without a certificate) is permanent and keeps throwing; a file read
   * failure is retried on every connect and, once it succeeds, the existing
   * client's socket options are updated so the next dial presents the material.
   */
  private ensureTlsMaterial(): void {
    if (!this.tlsSetupError) return;
    assertAuthConfig(this.config);
    this.loadTlsMaterial();
    this.tlsSetupError = null;
    if (this._client) this._client.options.tls = this.composeTlsOptions();
    this.logger.log('TLS material loaded on retry');
  }

  private initClient(): void {
    const client = this.createValkeyClient(this.config.connectionName ?? 'BetterDB-Monitor');
    this._client = client;

    // Identity-guard the state writes: iovalkey emits `close` asynchronously
    // after disconnect(), so a discarded client can fire after a fresh client
    // has already connected. Without the guard, that stale `close` would flip
    // `connected` to false on a healthy connection.
    client.on('connect', () => {
      if (this._client !== client) return;
      this.connected = true;
    });

    client.on('error', (err) => {
      this.logger.error(`Connection error: ${err.message}`);
      if (this._client !== client) return;
      this.connected = false;
    });

    client.on('close', () => {
      if (this._client !== client) return;
      this.connected = false;
    });

    // iovalkey reads `options.tls` when it opens each socket, so refreshing it
    // here (which updates this client's options) lets an automatic reconnect
    // present a rotated certificate from disk.
    client.on('reconnecting', () => {
      if (this._client !== client) return;
      this.refreshTlsMaterial(true);
    });

    // After an automatic reconnect the server may map the session to a
    // different ACL user (rotated certificate, changed ACL); refresh the cached
    // identity so list() does not keep reporting the previous one. The first
    // `ready` is the initial connect, which doConnect() probes itself after the
    // handshake SELECT and capability detection; probing here as well would
    // queue a second WHOAMI ahead of those and could overwrite the fresher value.
    let initialReady = true;
    client.on('ready', () => {
      if (this._client !== client) return;
      this.connectionGeneration++;
      // A new socket may reach an upgraded server or a changed ACL.
      this.keyScanNoTouch = undefined;
      if (initialReady) {
        initialReady = false;
        return;
      }
      void this.probeAuthenticatedUser(client).then((user) => {
        if (this._client === client) this.authenticatedUser = user;
      });
    });
  }

  constructor(config: UnifiedDatabaseAdapterConfig) {
    this.config = config;
    this.connectionId = config.connectionId ?? `conn:${config.host}:${config.port}`;
    this.tunnelKey = `${this.connectionId}:${randomUUID()}`;
    this.usesTunnel = !!config.sshTunnel?.enabled;
    this.connectHost = config.host;
    this.connectPort = config.port;

    if (this.usesTunnel && !config.sshTunnelService) {
      throw new Error('sshTunnelService is required when an SSH tunnel is configured');
    }

    try {
      assertAuthConfig(config);
      this.loadTlsMaterial();
    } catch (error) {
      this.tlsSetupError = error instanceof Error ? error : new Error(String(error));
    }

    // Without a tunnel, create the client eagerly (existing behaviour). With a
    // tunnel we must open the tunnel first (async) to know the local port, so
    // the client is created in connect().
    if (!this.usesTunnel) {
      this.initClient();
    }
  }

  private async establishTunnel(): Promise<void> {
    const tunnel = this.config.sshTunnel!;
    const service = this.config.sshTunnelService!;
    const localPort = await service.createTunnel(this.tunnelKey, {
      sshHost: tunnel.host,
      sshPort: tunnel.port,
      sshUsername: tunnel.username,
      authMethod: tunnel.authMethod,
      password: tunnel.password,
      keySource: tunnel.keySource,
      privateKey: tunnel.privateKey,
      privateKeyPath: tunnel.privateKeyPath,
      passphrase: tunnel.passphrase,
      hostKeyFingerprint: tunnel.hostKeyFingerprint,
      // Trust-on-first-use: record the key the server presents so the registry
      // can persist it and pin it on the next connect.
      onHostKey: (fingerprint) => {
        this.observedHostKeyFingerprint = fingerprint;
      },
      // If the tunnel drops on its own, stop dialing the dead local port.
      onUnexpectedClose: () => this.handleTunnelDropped(),
      remoteHost: this.config.host,
      remotePort: this.config.port,
    });
    this.connectHost = '127.0.0.1';
    this.connectPort = localPort;
    this.tunnelActive = true;
  }

  /**
   * Called when the SSH tunnel drops unexpectedly. Discards the client (so
   * iovalkey stops retrying the now-dead loopback port, whose number the OS may
   * reassign to another process) and resets state so the next connect()
   * re-establishes the tunnel.
   */
  private handleTunnelDropped(): void {
    if (!this.tunnelActive) {
      return;
    }
    this.logger.warn('SSH tunnel dropped; marking connection down until re-established');
    this.tunnelActive = false;
    this.connected = false;
    if (this._client) {
      this._client.disconnect();
      this._client = null;
    }
    // The CLI client rode the same tunnel, so it now points at the dead local
    // port too. Discard it so getCliClient() rebuilds it after re-establish.
    if (this.cliClient) {
      this.cliClient.disconnect();
      this.cliClient = null;
    }
    this.connectHost = this.config.host;
    this.connectPort = this.config.port;
  }

  private async teardownTunnel(): Promise<void> {
    if (this.tunnelActive && this.config.sshTunnelService) {
      await this.config.sshTunnelService.closeTunnel(this.tunnelKey).catch(() => {});
      this.tunnelActive = false;
      // The current client's options still point at the now-closed local port,
      // so it must be rebuilt (against a freshly established tunnel) before the
      // next connect(). Discard it and restore the pre-tunnel target.
      if (this._client) {
        this._client.disconnect();
        this._client = null;
      }
      if (this.cliClient) {
        this.cliClient.disconnect();
        this.cliClient = null;
      }
      this.connectHost = this.config.host;
      this.connectPort = this.config.port;
    }
  }

  /** The host-key fingerprint observed on connect, if learned via TOFU. */
  getObservedHostKeyFingerprint(): string | undefined {
    return this.observedHostKeyFingerprint;
  }

  /** ACL user the server reported for the current session, when known. */
  getAuthenticatedUser(): string | undefined {
    return this.authenticatedUser;
  }

  /**
   * Ask the server which ACL user this session runs as. Best effort: servers
   * without ACL (Redis < 6) or users without the permission simply yield
   * undefined. In certificate mode this is the only way to see whether the
   * certificate mapped to the intended user or fell back to `default`.
   */
  private async probeAuthenticatedUser(client: Valkey = this.client): Promise<string | undefined> {
    try {
      const reply = await withTimeout(client.call('ACL', 'WHOAMI'), WHOAMI_TIMEOUT_MS, 'ACL WHOAMI timed out');
      return typeof reply === 'string' && reply !== '' ? reply : undefined;
    } catch {
      return undefined;
    }
  }

  private connectPromise: Promise<void> | null = null;

  async connect(): Promise<void> {
    if (this.connectPromise) {
      return this.connectPromise;
    }
    this.connectPromise = this.doConnect();
    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  private async doConnect(): Promise<void> {
    try {
      this.ensureTlsMaterial();
      if (this.usesTunnel && !this.tunnelActive) {
        await this.establishTunnel();
      }
      if (!this._client) {
        this.initClient();
      }
      this.logger.log(`Connecting to ${this.client.options.host}:${this.client.options.port}...`);
      await this.client.connect();
      // iovalkey silently swallows a failed handshake SELECT (silentEmit), so an
      // invalid dbIndex (out of range, or SELECT rejected in cluster mode) would
      // otherwise leave the client connected and quietly running on db0. Select
      // explicitly so the failure is observable — but do NOT fail the whole
      // connection on it: dbIndex was stored-but-ignored before it was honored,
      // so stray values exist in saved configs, and a monitoring connection on
      // db0 beats a dead one (SELECT is also version-dependent on clusters —
      // illegal before Valkey 9, legal after). Fall back to db0 with a loud
      // warning; testConnection checks getActiveDbIndex() and stays strict.
      const dbIndex = this.config.dbIndex ?? 0;
      this.activeDbIndex = dbIndex;
      if (dbIndex > 0) {
        try {
          await this.client.select(dbIndex);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          // Only a server-side rejection means the index is unusable. A
          // transport error mid-SELECT must fail the connect instead: iovalkey
          // records the target db when SELECT is SENT and re-selects it on
          // auto-reconnect, so treating a dropped connection as "db0" would
          // leave activeDbIndex disagreeing with the client's real database
          // and mislabel every subsequent scan.
          if (!/^(ERR|NOPERM|WRONGPASS|NOAUTH)\b/i.test(message)) {
            throw error;
          }
          this.activeDbIndex = 0;
          // Pin the client's recorded target back to db0 (SELECT 0 is legal
          // everywhere, including cluster mode), so an auto-reconnect cannot
          // silently retry the rejected index and drift away from
          // activeDbIndex if the server's config changed in the meantime.
          await this.client.select(0).catch(() => undefined);
          this.logger.warn(
            `SELECT ${dbIndex} failed (${message}); ` +
              'falling back to db0 — check the connection\'s configured database index',
          );
        }
      }
      this.connected = true;
      this.logger.log('Connected successfully');
      await this.detectCapabilities();
      this.logger.log(`Detected ${this.capabilities?.dbType} ${this.capabilities?.version}`);
      this.authenticatedUser = await this.probeAuthenticatedUser();
      if (this.authenticatedUser) {
        this.logger.log(`Authenticated as ACL user '${this.authenticatedUser}'`);
      }
    } catch (error) {
      this.connected = false;
      await this.teardownTunnel();
      // A later setup step (the dbIndex SELECT, detectCapabilities) can fail
      // after the socket already connected and authenticated. teardownTunnel
      // only discards the client for a tunneled connection, so a direct
      // connection's client would otherwise stay open — leaking a live
      // session per failed attempt (e.g. each failed Test Connection call
      // with a bad dbIndex builds its own throwaway adapter).
      if (this._client) {
        this._client.disconnect();
        this._client = null;
      }
      this.logger.error(`Connection failed: ${error instanceof Error ? error.message : error}`);
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    if (this.cliClient) {
      await closeClient(this.cliClient);
      this.cliClient = null;
    }
    if (this._client) {
      await closeClient(this._client);
    }
    await this.teardownTunnel();
    this.connected = false;
  }

  isConnected(): boolean {
    return this.connected && this._client?.status === 'ready';
  }

  /**
   * Logical database the shared client is actually on: the configured dbIndex,
   * or 0 when the connect-time SELECT was rejected and the connection fell
   * back. testConnection compares this against the requested index so a bad
   * dbIndex fails validation even though a live connection tolerates it.
   */
  getActiveDbIndex(): number {
    return this.activeDbIndex ?? this.config.dbIndex ?? 0;
  }

  async ping(): Promise<boolean> {
    try {
      const response = await this.client.ping();
      return response === 'PONG';
    } catch {
      return false;
    }
  }

  async reconnectClient(): Promise<void> {
    const silent = this._client;
    const running = this.connectPromise;
    this._client = null;
    this.connected = false;
    silent?.disconnect();
    await running?.catch(() => undefined);
    if (!this.isConnected()) await this.connect();
  }

  async pingOnNewConnection(timeoutMs: number): Promise<boolean> {
    if (this.usesTunnel && !this.tunnelActive) {
      return false;
    }
    const probe = this.createValkeyClient('BetterDB-Health-Probe', 0, {
      connectTimeout: timeoutMs,
      commandTimeout: timeoutMs,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
      enableReadyCheck: false,
    });
    probe.on('error', () => undefined);
    try {
      await probe.connect();
      await probe.ping();
      return true;
    } catch (error) {
      return error instanceof Error && error.name === 'ReplyError';
    } finally {
      probe.disconnect();
    }
  }

  async getInfo(sections?: string[]): Promise<Record<string, unknown>> {
    if (this.isProxy) {
      // One INFO for all sections, so the proxy asks each shard once. The
      // proxy section says whether every shard answered.
      const wanted = (sections?.length ? sections : PROXY_DEFAULT_INFO_SECTIONS).map((s) =>
        s.toLowerCase(),
      );
      const extra = wanted.includes('proxy') ? [] : ['proxy'];
      // The server section's run_id is made from the shards' node ids, which
      // only the per-shard sections list: errorstats is the shortest. The proxy
      // answers INFO server alone without the shards, so a shard that is down
      // doesn't fail that read: the run_id is then the proxy's own.
      const shardsOptional = !wanted.some((s) => PROXY_SHARD_SECTIONS.includes(s));
      if (wanted.includes('server') && shardsOptional) {
        extra.push('errorstats');
      }
      const info = foldProxyShards(
        InfoParser.parse((await this.client.call('INFO', ...wanted, ...extra)) as string),
        { shardsOptional },
      );
      for (const section of extra) delete info[section];
      return info;
    }
    let infoString: string;
    if (sections && sections.length > 1) {
      // Passing MULTIPLE sections to a single INFO call is a Redis 7.0+/Valkey
      // feature — Redis <7 and forks like KeyDB reject it with "ERR syntax
      // error" (breaks e.g. KeyDB→Valkey migration analysis). Fetch each section
      // separately (single-section INFO is universal) and concatenate.
      const parts = await Promise.all(sections.map((section) => this.client.info(section)));
      infoString = parts.join('\n');
    } else if (sections && sections.length === 1) {
      infoString = await this.client.info(sections[0]);
    } else {
      infoString = await this.client.info();
    }
    return InfoParser.parse(infoString);
  }

  getCapabilities(): DatabaseCapabilities {
    if (!this.capabilities) {
      throw new Error('Capabilities not yet detected. Call connect() first.');
    }
    return this.capabilities;
  }

  async refreshCapabilities(): Promise<void> {
    await this.detectCapabilities();
  }

  private async detectCapabilities(): Promise<void> {
    // A reconnect may reach an upgraded server, so NO-TOUCH is asked again.
    this.keyScanNoTouch = undefined;
    const info = await this.getInfo(['server']);
    const version = InfoParser.getVersion(info);
    this.isProxy = isProxyServer(info.server as Record<string, unknown> | undefined);

    if (!version) {
      throw new Error('Could not detect database version');
    }

    const isValkey = InfoParser.isValkey(info);
    const versionParts = version.split('.').map((v) => parseInt(v, 10));
    const majorVersion = versionParts[0] || 0;
    const minorVersion = versionParts[1] || 0;

    const slotStats = supportsClusterSlotStats(isValkey ? 'valkey' : 'redis', version);

    // Sentinel mode is reported in the Server section (spelled differently per
    // engine: server_mode on Valkey unless extended-redis-compat, else redis_mode;
    // redis_mode on Redis). Captured here so a wedged Sentinel is still identifiable
    // later without a fresh INFO. See AnomalyService.connectionIsSentinel.
    const isSentinel = InfoParser.isSentinelMode(
      (info.server ?? info) as Record<string, unknown>,
    );
    if (isSentinel) {
      this.capabilities = {
        dbType: isValkey ? 'valkey' : 'redis',
        version,
        hasSlotStats: false,
        hasCommandLog: false,
        hasClusterSlotStats: false,
        hasLatencyMonitor: false,
        hasAclLog: majorVersion >= 6,
        hasMemoryDoctor: false,
        hasConfig: false,
        hasVectorSearch: false,
        clusterEnabled: false,
        isSentinel: true,
      };
      return;
    }

    // Probe whether CONFIG is available (disabled on managed services like AWS ElastiCache)
    let hasConfig = true;
    try {
      await this.client.config('GET', 'maxmemory');
    } catch (error) {
      // valkey-proxy answers CONFIG, but not for a setting that differs between nodes.
      if (!(this.isProxy && isNotSameError(error))) hasConfig = false;
    }
    if (!hasConfig) {
      this.logger.warn(
        'CONFIG command is not available (common on managed Redis services like AWS ElastiCache). Config monitoring will be disabled.',
      );
    }

    // Probe whether FT._LIST is available (Search module loaded)
    let hasVectorSearch = false;
    try {
      const result = await this.client.call('FT._LIST');
      if (Array.isArray(result)) {
        hasVectorSearch = true;
      }
    } catch {
      // Search module not loaded
    }

    let clusterEnabled = false;
    let clusterProbeFailed = false;
    try {
      const clusterInfo = await this.getInfo(['cluster']);
      clusterEnabled =
        (clusterInfo.cluster as Record<string, unknown> | undefined)?.cluster_enabled === '1';
    } catch {
      clusterEnabled = false;
      clusterProbeFailed = true;
    }

    this.capabilities = {
      dbType: isValkey ? 'valkey' : 'redis',
      version,
      hasSlotStats: slotStats,
      hasCommandLog: isValkey && (majorVersion > 8 || (majorVersion === 8 && minorVersion >= 1)), // Still Valkey-only
      hasClusterSlotStats: slotStats,
      // valkey-proxy doesn't answer LATENCY or MEMORY DOCTOR. It answers ACL
      // USERS and ACL LIST, which the config monitor reads under hasAclLog, but
      // not ACL LOG, which the runtime capability tracker turns off on its own.
      hasLatencyMonitor: !this.isProxy,
      hasAclLog: majorVersion >= 6,
      hasMemoryDoctor: !this.isProxy,
      hasConfig,
      hasVectorSearch,
      clusterEnabled,
      clusterProbeFailed,
      isProxy: this.isProxy,
      // Non-Sentinel path: a Sentinel connection returns early above with
      // isSentinel: true, so reaching here means this is not a Sentinel.
      isSentinel: false,
    };
  }

  // MEMORY USAGE on a FalkorDB graphdata key sees only the module's key header
  // (~32 bytes), so graphs are sized with GRAPH.MEMORY USAGE and get node + edge
  // count as their cardinality. Either value is null when its command fails
  // (e.g. an older FalkorDB without GRAPH.MEMORY), leaving the caller's own
  // figures in place. GRAPH.MEMORY is cached and budgeted (see
  // GRAPH_MEMORY_PROBES_PER_SCAN); the node + edge count costs <1 ms and always runs.
  private async probeGraphKey(
    client: Valkey,
    db: number,
    key: string,
  ): Promise<{ memoryBytes: number | null; cardinality: number | null }> {
    const cacheKey = `${db}:${key}`;
    const cached = this.graphMemoryCache.get(cacheKey);
    const fresh = cached !== undefined && Date.now() - cached.measuredAt < GRAPH_MEMORY_TTL_MS;
    const measure = !fresh && this.graphMemoryProbesLeft > 0;

    const pipeline = client
      .pipeline()
      .call(
        'GRAPH.RO_QUERY',
        key,
        'CALL db.meta.stats() YIELD nodeCount, relCount RETURN nodeCount + relCount',
      );
    if (measure) {
      this.graphMemoryProbesLeft--;
      pipeline.call('GRAPH.MEMORY', 'USAGE', key);
    }
    const [statsResult, memResult] = (await pipeline.exec()) || [];

    // Flat [field, value, ...] reply; total_graph_sz_mb is whole megabytes,
    // rounded down.
    let memoryBytes: number | null = cached?.bytes ?? null;
    if (memResult && !memResult[0] && Array.isArray(memResult[1])) {
      const reply = memResult[1] as unknown[];
      const idx = reply.findIndex((field) => String(field) === 'total_graph_sz_mb');
      const mb = idx >= 0 ? Number(reply[idx + 1]) : NaN;
      if (Number.isFinite(mb)) {
        memoryBytes = mb * 1024 * 1024;
        this.graphMemoryCache.set(cacheKey, { bytes: memoryBytes, measuredAt: Date.now() });
      }
    }

    // [header, rows, statistics] with a single row holding the count.
    let cardinality: number | null = null;
    if (statsResult && !statsResult[0] && Array.isArray(statsResult[1])) {
      const rows = (statsResult[1] as unknown[])[1];
      const count = Array.isArray(rows) && Array.isArray(rows[0]) ? Number(rows[0][0]) : NaN;
      if (Number.isFinite(count)) cardinality = count;
    }

    return { memoryBytes, cardinality };
  }

  async getInfoParsed(sections?: string[]): Promise<InfoResponse> {
    const info = await this.getInfo(sections);
    return MetricsParser.parseInfoToTyped(info);
  }

  async getSlowLog(
    count: number = 10,
    excludeClientName?: string,
    startTime?: number,
    endTime?: number,
  ): Promise<SlowLogEntry[]> {
    // Fetch more entries if filtering to ensure we return enough results
    const fetchCount = excludeClientName || startTime || endTime ? count * 5 : count;
    const rawLog = await this.client.slowlog('GET', fetchCount);
    let entries = MetricsParser.parseSlowLog(rawLog as unknown[]);

    // excludeMonitor passes the seed name as a flag. Hide every BetterDB client,
    // including BetterDB-Monitor-Node-*, not only that exact name.
    if (excludeClientName) {
      entries = entries.filter((entry) => !isBetterDbClientName(entry.clientName));
    }

    if (startTime) {
      entries = entries.filter((entry) => entry.timestamp >= startTime);
    }
    if (endTime) {
      entries = entries.filter((entry) => entry.timestamp <= endTime);
    }

    return entries.slice(0, count);
  }

  async getSlowLogLength(): Promise<number> {
    return (await this.client.slowlog('LEN')) as number;
  }

  async resetSlowLog(): Promise<void> {
    await this.client.slowlog('RESET');
  }

  async getCommandLog(count: number = 10, type?: CommandLogType): Promise<CommandLogEntry[]> {
    if (!this.capabilities?.hasCommandLog) {
      throw new Error('COMMANDLOG not supported on this database version');
    }

    // COMMANDLOG requires a type parameter, default to 'slow' if not provided
    const logType = type || 'slow';
    const rawLog = (await this.client.call('COMMANDLOG', 'GET', count, logType)) as unknown[];

    return MetricsParser.parseCommandLog(rawLog);
  }

  async getCommandLogLength(type?: CommandLogType): Promise<number> {
    if (!this.capabilities?.hasCommandLog) {
      throw new Error('COMMANDLOG not supported on this database version');
    }

    // COMMANDLOG requires a type parameter, default to 'slow' if not provided
    const logType = type || 'slow';
    return (await this.client.call('COMMANDLOG', 'LEN', logType)) as number;
  }

  async resetCommandLog(type?: CommandLogType): Promise<void> {
    if (!this.capabilities?.hasCommandLog) {
      throw new Error('COMMANDLOG not supported on this database version');
    }

    // COMMANDLOG requires a type parameter, default to 'slow' if not provided
    const logType = type || 'slow';
    await this.client.call('COMMANDLOG', 'RESET', logType);
  }

  async getLatestLatencyEvents(): Promise<LatencyEvent[]> {
    const rawEvents = await this.client.call('LATENCY', 'LATEST');
    const events: LatencyEvent[] = [];

    for (const event of rawEvents as unknown[][]) {
      events.push({
        eventName: event[0] as string,
        timestamp: event[1] as number,
        latency: event[2] as number,
      });
    }

    return events;
  }

  async getLatencyHistory(eventName: string): Promise<LatencyHistoryEntry[]> {
    const rawHistory = await this.client.call('LATENCY', 'HISTORY', eventName);
    const history: LatencyHistoryEntry[] = [];

    for (const entry of rawHistory as unknown[][]) {
      history.push({
        timestamp: entry[0] as number,
        latency: entry[1] as number,
      });
    }

    return history;
  }

  async getLatencyHistogram(commands?: string[]): Promise<Record<string, LatencyHistogram>> {
    const args: string[] =
      commands && commands.length > 0
        ? ['LATENCY', 'HISTOGRAM', ...commands]
        : ['LATENCY', 'HISTOGRAM'];
    const rawData = await this.client.call(...(args as [string, ...string[]]));

    const result: Record<string, LatencyHistogram> = {};

    if (!Array.isArray(rawData)) {
      return result;
    }

    for (let i = 0; i < rawData.length; i += 2) {
      try {
        const commandName = rawData[i] as string;
        const details = rawData[i + 1] as unknown[];

        if (!commandName || !Array.isArray(details) || details.length < 4) {
          continue;
        }

        let calls = 0;
        const histogram: { [bucket: string]: number } = {};

        for (let j = 0; j < details.length; j++) {
          if (details[j] === 'calls') {
            calls = details[j + 1] as number;
            j++;
          } else if (details[j] === 'histogram_usec') {
            const buckets = details[j + 1] as number[];
            if (Array.isArray(buckets)) {
              for (let k = 0; k < buckets.length; k += 2) {
                const bucket = buckets[k];
                const count = buckets[k + 1];
                histogram[bucket.toString()] = count;
              }
            }
            break;
          }
        }

        result[commandName] = {
          calls,
          histogram,
        };
      } catch {
        continue;
      }
    }

    return result;
  }

  async resetLatencyEvents(eventName?: string): Promise<void> {
    if (eventName) {
      await this.client.call('LATENCY', 'RESET', eventName);
    } else {
      await this.client.call('LATENCY', 'RESET');
    }
  }

  async getLatencyDoctor(): Promise<string> {
    return (await this.client.call('LATENCY', 'DOCTOR')) as string;
  }

  async getMemoryStats(): Promise<MemoryStats> {
    const rawStats = await this.client.call('MEMORY', 'STATS');
    return MetricsParser.parseMemoryStats(rawStats as Record<string, unknown>) as MemoryStats;
  }

  async getMemoryDoctor(): Promise<string> {
    return (await this.client.call('MEMORY', 'DOCTOR')) as string;
  }

  async getClients(filters?: ClientFilters): Promise<ClientInfo[]> {
    let clientListString: string;

    if (filters?.type) {
      clientListString = (await this.client.call('CLIENT', 'LIST', 'TYPE', filters.type)) as string;
    } else if (filters?.id && filters.id.length > 0) {
      clientListString = (await this.client.call('CLIENT', 'LIST', 'ID', ...filters.id)) as string;
    } else {
      clientListString = (await this.client.call('CLIENT', 'LIST')) as string;
    }

    return MetricsParser.parseClientList(clientListString);
  }

  async getClientById(id: string): Promise<ClientInfo | null> {
    const clientListString = (await this.client.call('CLIENT', 'LIST', 'ID', id)) as string;
    const clients = MetricsParser.parseClientList(clientListString);
    return clients.length > 0 ? clients[0] : null;
  }

  async killClient(filters: ClientFilters): Promise<number> {
    if (filters.id && filters.id.length > 0) {
      let killed = 0;
      for (const id of filters.id) {
        const result = await this.client.call('CLIENT', 'KILL', 'ID', id);
        if (result === 'OK' || result === 1) {
          killed++;
        }
      }
      return killed;
    } else if (filters.type) {
      return (await this.client.call('CLIENT', 'KILL', 'TYPE', filters.type)) as number;
    } else {
      throw new Error('Must provide either id or type filter for killClient');
    }
  }

  async getAclLog(count: number = 10): Promise<AclLogEntry[]> {
    const rawLog = await this.client.call('ACL', 'LOG', count);
    return MetricsParser.parseAclLog(rawLog as unknown[]);
  }

  async resetAclLog(): Promise<void> {
    await this.client.call('ACL', 'LOG', 'RESET');
  }

  async getAclUsers(): Promise<string[]> {
    const users = await this.client.call('ACL', 'USERS');
    return users as string[];
  }

  async getAclList(): Promise<string[]> {
    const aclList = await this.client.call('ACL', 'LIST');
    return aclList as string[];
  }

  async getRole(): Promise<RoleInfo> {
    const roleData = await this.client.call('ROLE');
    const role = roleData as unknown[];
    const roleName = role[0] as string;

    if (roleName === 'master') {
      const replicationOffset = role[1] as number;
      const rawReplicas = role[2] as unknown[][];
      const replicas: ReplicaInfo[] = rawReplicas.map((r) => ({
        ip: r[0] as string,
        port: r[1] as number,
        state: r[2] as string,
        offset: r[3] as number,
        lag: r[4] as number,
      }));

      return {
        role: 'master',
        replicationOffset,
        replicas,
      };
    } else if (roleName === 'slave') {
      return {
        role: 'slave',
        masterHost: role[1] as string,
        masterPort: role[2] as number,
        masterLinkStatus: role[3] as string,
        masterReplicationOffset: role[4] as number,
      };
    } else {
      return {
        role: 'sentinel',
      };
    }
  }

  /**
   * `SENTINEL MASTERS` — every master this Sentinel monitors, with the address
   * Sentinel currently has recorded for each.
   */
  async getSentinelMasters(): Promise<SentinelNodeInfo[]> {
    const raw = await this.client.call('SENTINEL', 'MASTERS');
    return MetricsParser.parseSentinelNodes(raw as unknown[]);
  }

  /** `SENTINEL REPLICAS <master>` — the replicas Sentinel believes follow a master. */
  async getSentinelReplicas(masterName: string): Promise<SentinelNodeInfo[]> {
    const raw = await this.client.call('SENTINEL', 'REPLICAS', masterName);
    return MetricsParser.parseSentinelNodes(raw as unknown[]);
  }

  /** `SENTINEL SENTINELS <master>` — the other Sentinels monitoring a master. */
  async getSentinelPeers(masterName: string): Promise<SentinelNodeInfo[]> {
    const raw = await this.client.call('SENTINEL', 'SENTINELS', masterName);
    return MetricsParser.parseSentinelNodes(raw as unknown[]);
  }

  async getClusterInfo(): Promise<Record<string, string>> {
    const infoString = await this.client.call('CLUSTER', 'INFO');
    const lines = (infoString as string).trim().split('\n');
    const info: Record<string, string> = {};

    for (const line of lines) {
      const [key, value] = line.split(':');
      if (key && value) {
        info[key.trim()] = value.trim();
      }
    }

    return info;
  }

  async getClusterNodes(): Promise<ClusterNode[]> {
    const nodesString = await this.client.call('CLUSTER', 'NODES');
    return MetricsParser.parseClusterNodes(nodesString as string);
  }

  /**
   * Fetch the authoritative shard-grouped topology via `CLUSTER SHARDS`
   * (Valkey/Redis 7.0+). Rejects if the command is unsupported; callers that
   * only need it as a refinement should catch and degrade rather than fail.
   */
  async getClusterShards(): Promise<ClusterShard[]> {
    const raw = await this.client.call('CLUSTER', 'SHARDS');
    return MetricsParser.parseClusterShards(raw as unknown[]);
  }

  async getClusterSlotStats(
    orderBy: 'key-count' | 'cpu-usec' = 'key-count',
    limit: number = 100,
  ): Promise<SlotStats> {
    if (!this.capabilities?.hasClusterSlotStats) {
      throw new Error('CLUSTER SLOT-STATS not supported on this database version');
    }

    // Validate and clamp limit to valid range (1 to total cluster slots)
    const validLimit = Math.max(1, Math.min(limit, CLUSTER_TOTAL_SLOTS));

    const rawStats = await this.client.call(
      'CLUSTER',
      'SLOT-STATS',
      'ORDERBY',
      orderBy,
      'LIMIT',
      validLimit,
    );
    return MetricsParser.parseSlotStats(rawStats as unknown[]);
  }

  // Through valkey-proxy, a setting that differs between nodes fails with
  // "all responses not same". The callers take an error as unknown, where
  // null would mean the setting is empty or unsupported.
  async getConfigValue(parameter: string): Promise<string | null> {
    const result = (await this.client.config('GET', parameter)) as string[];
    const config = MetricsParser.parseConfigGet(result);
    return config[parameter] || null;
  }

  async getConfigValues(pattern: string): Promise<ConfigGetResponse> {
    if (this.isProxy) return this.getProxyConfigValues(pattern);
    const result = (await this.client.config('GET', pattern)) as string[];
    return MetricsParser.parseConfigGet(result);
  }

  /**
   * valkey-proxy answers CONFIG GET only when every node gives the same reply,
   * so a glob over per-node settings (port, dir) always fails. The pattern is
   * asked as it is first. When the nodes disagree, the PROXY_CONFIG_KEYS it
   * matches are asked in one CONFIG GET, then one by one, so a setting that
   * differs between nodes is reported as such and the rest are still read.
   */
  private async getProxyConfigValues(pattern: string): Promise<ConfigGetResponse> {
    const glob = /[*?[]/.test(pattern);
    const asked = [[pattern], ...(glob ? [proxyConfigKeys(pattern)] : [])];
    for (const keys of asked) {
      if (keys.length === 0) return {};
      try {
        return MetricsParser.parseConfigGet((await this.client.config('GET', ...keys)) as string[]);
      } catch (error) {
        if (!isNotSameError(error)) throw error;
      }
    }
    const keys = asked[asked.length - 1];
    const pipeline = this.client.pipeline();
    for (const key of keys) pipeline.config('GET', key);
    const config: ConfigGetResponse = {};
    for (const [i, [err, result]] of ((await pipeline.exec()) ?? []).entries()) {
      if (!err) Object.assign(config, MetricsParser.parseConfigGet(result as string[]));
      else if (isNotSameError(err)) config[keys[i]] = DIFFERS_BETWEEN_NODES;
      else throw err;
    }
    return config;
  }

  async getDbSize(): Promise<number> {
    return await this.client.dbsize();
  }

  async getLastSaveTime(): Promise<number> {
    return await this.client.lastsave();
  }

  /**
   * Logical databases that currently hold keys, from `INFO keyspace`
   * (`db<N>:keys=...` lines — the section only lists non-empty databases).
   * Returns [] when the section is empty or unavailable (e.g. cluster mode
   * proxies that hide it), in which case the caller falls back to scanning
   * the connection's own database.
   */
  private async listKeyspaceDatabases(): Promise<KeyspaceDatabase[]> {
    try {
      // Reuse the centralized INFO keyspace parser (MetricsParser via
      // getInfoParsed) rather than a second regex: it is the single definition
      // of a db entry and already drops malformed `db<N>:` lines as raw strings.
      const { keyspace } = await this.getInfoParsed(['keyspace']);
      return parseKeyspaceDatabases(keyspace);
    } catch (error) {
      this.logger.debug(
        `Could not list keyspace databases: ${error instanceof Error ? error.message : error}`,
      );
      return [];
    }
  }

  /**
   * Scan every non-empty logical database of this instance, one result per
   * database. The databases are discovered via `INFO keyspace` rather than
   * `DBSIZE` on the connected database alone, so an instance whose keys live
   * outside the configured dbIndex (e.g. everything in db1, nothing in db0)
   * is still analyzed. Databases other than the connection's own are visited
   * through a short-lived client SELECTed onto that database — the shared
   * client never switches databases, so concurrent monitoring is unaffected.
   *
   * With `wholeCluster` on a cluster connection, every primary that serves
   * slots is scanned instead of this node alone, one result per primary and
   * database.
   */
  async collectKeyAnalytics(options: KeyAnalyticsOptions): Promise<KeyAnalyticsResult[]> {
    this.graphMemoryProbesLeft = GRAPH_MEMORY_PROBES_PER_SCAN;
    const now = Date.now();
    for (const [cacheKey, entry] of this.graphMemoryCache) {
      if (now - entry.measuredAt >= GRAPH_MEMORY_MAX_AGE_MS) this.graphMemoryCache.delete(cacheKey);
    }
    // The shared client's ACTUAL database, which differs from config.dbIndex
    // when the connect-time SELECT fell back to db0.
    const ownDb = this.activeDbIndex ?? this.config.dbIndex ?? 0;
    const clusterEnabled = this.capabilities?.clusterEnabled === true;
    // The other primaries are dialled at the addresses the cluster announces,
    // which an SSH tunnel does not carry, and a proxy has no nodes to dial.
    if (options.wholeCluster && clusterEnabled && !this.usesTunnel && !this.isProxy) {
      const results = await this.collectClusterKeyAnalytics(ownDb, options);
      if (results) return results;
    }

    const replica = clusterEnabled && (await this.onReplica());

    // Sibling databases share ONE scratch client that SELECTs between them, so
    // an N-database instance opens one extra connection per scan rather than
    // one per database.
    let scratch: Valkey | null = null;
    // The database the scratch client is known to be on; null when unknown.
    let scratchDb: number | null = null;
    // What this scan's scratch client answered, kept apart from the adapter
    // field: a reconnect of the main client clears that one mid-scan.
    let scratchNoTouch = false;
    const openScratch = async (db: number): Promise<Valkey> => {
      // After a tunnel drop, connectHost/connectPort point at the real (possibly
      // bastion-only) endpoint; a scratch client built now would dial it directly
      // and bypass the tunnel. Treat the database as failed instead, mirroring
      // getCliClient's guard.
      if (this.usesTunnel && !this.tunnelActive) {
        throw new Error('SSH tunnel is not established');
      }
      if (!scratch) {
        scratch = this.createValkeyClient(
          `${this.config.connectionName ?? 'BetterDB-Monitor'}-keyscan`,
          db,
          {
            // The configured host can stand for several nodes (an ElastiCache
            // configuration endpoint, round-robin DNS): dial the node the
            // shared client is on, or the scan and the role, node id and key
            // counts read there would describe different nodes.
            ...(this.getServingEndpoint() ?? {}),
            // A reconnected socket would come back without NO-TOUCH, READONLY
            // and the selected database.
            retryStrategy: () => null,
            commandTimeout: KEY_SCAN_COMMAND_TIMEOUT_MS,
          },
        );
        scratch.on('error', (err) => {
          this.logger.debug(`Scratch client error: ${err.message}`);
        });
        try {
          await scratch.connect();
          scratchNoTouch = await this.prepareKeyScanClient(scratch, replica);
        } catch (error) {
          // A half-prepared client must not be reused without NO-TOUCH.
          await closeClient(scratch);
          scratch = null;
          throw error;
        }
        // A new connection is on db0 until a SELECT succeeds.
        scratchDb = db === 0 ? 0 : null;
      }
      // iovalkey silently swallows a failed handshake SELECT (silentEmit), so
      // a client that cannot SELECT this db (e.g. a restricted ACL) would
      // otherwise keep scanning the previous db while results are tagged with
      // `db`. Select explicitly so that failure surfaces as a per-db failure.
      // db0 on a fresh connection needs none, so an ACL without SELECT still
      // gets its own database read here.
      if (scratchDb !== db) {
        scratchDb = null;
        await scratch.select(db);
        scratchDb = db;
      }
      return scratch;
    };
    // Drop a broken connection so the next database rebuilds rather than
    // reusing a dead client; a client that is still ready (e.g. a per-db
    // SELECT/scan error) is kept and reused for the remaining databases.
    const dropBrokenScratch = async (): Promise<void> => {
      if (scratch && scratch.status !== 'ready') {
        await closeClient(scratch);
        scratch = null;
        scratchDb = null;
      }
    };
    // The size probes (STRLEN, HLEN, ...) count as an access on the shared
    // client: every sampled key would read as idle since the previous scan and
    // never as stale. The connection's own database is therefore read on the
    // scratch client whenever that one can leave access times alone. A cluster
    // replica is read there too, for READONLY: without it a replica answers
    // every key command with MOVED.
    const ownDbClient = async (db: number): Promise<Valkey> => {
      const tunnelDown = this.usesTunnel && !this.tunnelActive;
      if (tunnelDown || (this.keyScanNoTouch === false && !replica)) return this.client;
      try {
        const client = await openScratch(db);
        return scratchNoTouch || replica ? client : this.client;
      } catch (error) {
        this.logger.debug(
          `Key analytics reads db${db} on the shared connection: ${error instanceof Error ? error.message : error}`,
        );
        await dropBrokenScratch();
        return this.client;
      }
    };

    try {
      // Through getInfo, so a proxy connection is marked under the same run id
      // anomaly detection reads for it.
      const ownRunId = async () =>
        ((await this.getInfo(['server'])).server as Record<string, unknown> | undefined)?.run_id;
      return await this.markingKeyScan(ownRunId, async () =>
        this.scanDatabases(
          await this.listKeyspaceDatabases(),
          ownDb,
          options,
          (db) => (db === ownDb ? ownDbClient(db) : openScratch(db)),
          dropBrokenScratch,
        ),
      );
    } finally {
      if (scratch) {
        await closeClient(scratch);
      }
    }
  }

  /**
   * `CLIENT NO-TOUCH` (Valkey and Redis 7.2+) keeps the scan from resetting the
   * idle time it reports. A server that refuses it is remembered, so later
   * scans do not open a connection for nothing, and do not ask again: a command
   * the ACL refuses is an entry in the server's ACL LOG each time.
   */
  private async prepareKeyScanClient(client: Valkey, replica: boolean): Promise<boolean> {
    const noTouch =
      this.keyScanNoTouch !== false &&
      (await client.call('CLIENT', 'NO-TOUCH', 'ON').then(
        () => true,
        (err: Error) => {
          if (err.name !== 'ReplyError') throw err;
          return false;
        },
      ));
    this.keyScanNoTouch = noTouch;
    if (replica) {
      await client.call('READONLY').catch((err: Error) => {
        this.logger.debug(`READONLY refused on the key scan connection: ${err.message}`);
      });
    }
    return noTouch;
  }

  /** Whether the node this connection reached is a replica. One that cannot be told counts as one. */
  private async onReplica(): Promise<boolean> {
    try {
      const { replication } = await this.getInfo(['replication']);
      return (replication as Record<string, unknown> | undefined)?.role !== 'master';
    } catch {
      return true;
    }
  }

  /**
   * One connection per primary that serves slots, opened with this
   * connection's credentials at the address the cluster announces, so the
   * totals cover the cluster whichever node the configured endpoint reached.
   * Returns null when the first batch reaches no primary or every scan fails,
   * and the caller falls back to this node alone.
   */
  private async collectClusterKeyAnalytics(
    ownDb: number,
    options: KeyAnalyticsOptions,
  ): Promise<KeyAnalyticsResult[] | null> {
    let primaries: ClusterNode[];
    try {
      primaries = (
        await withTimeout(this.getClusterNodes(), KEY_SCAN_TOPOLOGY_TIMEOUT_MS, 'CLUSTER NODES timed out')
      ).filter(isServingPrimary);
    } catch (error) {
      this.logger.warn(
        `Key analytics could not read the cluster topology; scanning this node only: ${error instanceof Error ? error.message : error}`,
      );
      return null;
    }
    if (primaries.length === 0) return null;
    const connectionName = `${this.config.connectionName ?? 'BetterDB-Monitor'}-keyscan`;
    const results: KeyAnalyticsResult[] = [];
    const failures: unknown[] = [];
    let reached = 0;
    for (let start = 0; start < primaries.length; start += CLUSTER_KEY_SCAN_CONCURRENCY) {
      const batch = primaries.slice(start, start + CLUSTER_KEY_SCAN_CONCURRENCY);
      // getClient() re-reads rotated TLS files, which the readers copy.
      const parent = this.getClient();
      const opened = await Promise.all(
        batch.map((node) =>
          openNodeReader(parent, node, ownDb, {
            connectionName,
            commandTimeout: KEY_SCAN_COMMAND_TIMEOUT_MS,
            noTouch: this.keyScanNoTouch !== false,
          }),
        ),
      );
      if (opened.some((reader) => reader?.noTouch === false)) this.keyScanNoTouch = false;
      const readers = opened.map((reader) => reader?.client ?? null);
      try {
        const open = readers.filter((reader): reader is Valkey => reader !== null);
        reached += open.length;
        if (reached === 0) break;
        const scans = await Promise.allSettled(
          open.map((client) =>
            this.markingKeyScan(() => rawRunId(client), async () => {
              const databases = await this.keyspaceDatabasesOf(client);
              // As on the scratch client: db0 on a fresh connection needs no
              // SELECT, so an ACL without it still gets every primary read.
              let selected: number | null = ownDb === 0 ? 0 : null;
              return this.scanDatabases(databases, ownDb, options, async (db) => {
                if (selected !== db) {
                  selected = null;
                  await client.select(db);
                  selected = db;
                }
                return client;
              });
            }),
          ),
        );
        for (const scan of scans) {
          if (scan.status === 'fulfilled') results.push(...scan.value);
          else failures.push(scan.reason);
        }
      } finally {
        for (const reader of readers) reader?.disconnect();
      }
    }
    if (reached === 0) {
      this.logger.warn('Key analytics could not reach any cluster primary; scanning this node only');
      return null;
    }
    if (reached < primaries.length) {
      this.logger.warn(
        `Key analytics reached ${reached} of ${primaries.length} cluster primaries; the totals leave out the others`,
      );
    }
    if (failures.length > 0) {
      this.logger.warn(
        `Key analytics scan failed on ${failures.length} of ${reached} cluster primaries: ${failures[0] instanceof Error ? failures[0].message : failures[0]}`,
      );
    }
    if (results.every((r) => r.dbSize === 0) && failures.length > 0) {
      this.logger.warn('Key analytics read no cluster primary; scanning this node only');
      return null;
    }
    return results;
  }

  /**
   * Marks the server `readRunId` names as being scanned for as long as `scan`
   * runs, so anomaly detection does not report the scan's own traffic. A
   * server whose run id cannot be read is scanned unmarked.
   */
  private async markingKeyScan<T>(
    readRunId: () => Promise<unknown>,
    scan: () => Promise<T>,
  ): Promise<T> {
    const runId = await readRunId().catch(() => undefined);
    if (typeof runId !== 'string' || !runId) return scan();
    noteKeyScanStart(runId);
    try {
      return await scan();
    } finally {
      noteKeyScanEnd(runId);
    }
  }

  private async keyspaceDatabasesOf(client: Valkey): Promise<KeyspaceDatabase[]> {
    try {
      const info = InfoParser.parse(await client.info('keyspace'));
      return parseKeyspaceDatabases(MetricsParser.parseInfoToTyped(info).keyspace);
    } catch (error) {
      this.logger.debug(
        `Could not list keyspace databases: ${error instanceof Error ? error.message : error}`,
      );
      return [];
    }
  }

  private async scanDatabases(
    databases: KeyspaceDatabase[],
    ownDb: number,
    options: KeyAnalyticsOptions,
    clientFor: (db: number) => Promise<Valkey>,
    onFailure: () => Promise<void> = async () => undefined,
  ): Promise<KeyAnalyticsResult[]> {
    if (databases.length === 0) {
      // Empty instance or no keyspace section: preserve the single-db
      // behaviour (the dbSize === 0 early-return keeps this cheap).
      return [await this.scanDatabase(await clientFor(ownDb), ownDb, options)];
    }

    // Sampled scans share ONE sampleSize budget across the databases instead
    // of granting each one the full budget (16 populated databases would mean
    // 16x the SCAN + per-key pipeline work per collection). The budget is
    // split proportionally to each database's key count, with a floor so a
    // small database next to a huge sibling is still represented. Deep scans
    // (fullScan) visit everything by definition and ignore sampleSize.
    const totalKeys = databases.reduce((sum, entry) => sum + entry.keys, 0);
    const sampleBudget = (keys: number): number =>
      Math.max(
        Math.min(keys, MIN_DB_SAMPLE_SIZE),
        Math.round((options.sampleSize * keys) / Math.max(1, totalKeys)),
      );

    const results: KeyAnalyticsResult[] = [];
    const failures: unknown[] = [];
    // Sequential on purpose: SCAN + per-key pipelines are heavy, and running
    // the databases one after another keeps the load on the server no higher
    // than a single-db scan.
    for (const { db, keys } of databases) {
      const dbOptions = { ...options, sampleSize: sampleBudget(keys) };
      try {
        results.push(await this.scanDatabase(await clientFor(db), db, dbOptions, keys));
      } catch (error) {
        failures.push(error);
        this.logger.warn(
          `Key analytics scan failed on db${db}: ${error instanceof Error ? error.message : error}`,
        );
        await onFailure();
      }
    }
    // An empty-database result (dbSize 0) is not a real scan of any data, so it
    // must not mask the failures of data-bearing databases: only suppress the
    // rethrow when at least one database was actually scanned with data.
    if (results.every((r) => r.dbSize === 0) && failures.length > 0) {
      throw failures[0];
    }
    return results;
  }

  private async scanDatabase(
    client: Valkey,
    db: number,
    options: KeyAnalyticsOptions,
    // Key count already known from the INFO keyspace discovery (db<N>:keys=...),
    // so the sibling-database scans skip a redundant DBSIZE round-trip. Only the
    // single-db fallback, which has no INFO count, pays for DBSIZE.
    knownKeyCount?: number,
  ): Promise<KeyAnalyticsResult> {
    const dbSize = knownKeyCount ?? (await client.dbsize());
    if (dbSize === 0) {
      return { dbSize: 0, scanned: 0, patterns: [], db };
    }

    const patternsMap = new Map<string, KeyPatternData>();
    let keyDetails: KeyDetail[] = [];
    let cursor = '0';
    let scanned = 0;
    let probedAny = false;

    do {
      const [newCursor, scannedKeys] = await client.scan(cursor, 'COUNT', options.scanBatchSize);
      cursor = newCursor;
      const keys = options.fullScan
        ? scannedKeys
        : scannedKeys.slice(0, Math.max(0, options.sampleSize - scanned));
      // TYPE first, so each key gets only its own size probe. Probing every type
      // returned WRONGTYPE for the rest, which showed up in the server's
      // error_replies and tripped BetterDB's own error-reply detection.
      const types = await this.readKeyTypes(client, keys);

      for (let offset = 0; offset < keys.length; ) {
        // The first key of a scan goes alone: under an LFU policy its OBJECT
        // probe is refused, and one refusal is enough to learn that. Probing a
        // whole batch would put a batch of error replies on the server.
        const size = probedAny ? KEY_PROBE_PIPELINE_KEYS : 1;
        probedAny = true;
        const batch = keys.slice(offset, offset + size);
        const batchTypes = types.slice(offset, offset + size);
        offset += batch.length;

        let probes: KeyProbe[];
        let sentFreq: boolean;
        try {
          ({ probes, sentFreq } = await this.probeKeys(client, batch, batchTypes));
        } catch (err) {
          if (err instanceof KeyScanTimeoutError) throw err;
          scanned += batch.length;
          this.logger.debug(`Failed to inspect ${batch.length} keys from ${batch[0]}: ${err}`);
          continue;
        }

        for (const [index, key] of batch.entries()) {
          scanned++;

          const pattern = extractPattern(key);
          const stats = patternsMap.get(pattern) || {
            pattern,
            count: 0,
            totalMemory: 0,
            maxMemory: 0,
            totalCardinality: 0,
            maxCardinality: 0,
            totalIdleTime: 0,
            staleCount: 0,
            withTtl: 0,
            withoutTtl: 0,
            ttlValues: [],
            accessFrequencies: [],
          };

          try {
            let keyType = batchTypes[index];
            const { mem: memResult, object: objectResult, ttl: ttlResult, size: sizeResult } = probes[index];
            const idleResult = sentFreq ? undefined : objectResult;
            const freqResult = sentFreq ? objectResult : undefined;
            stats.count++;

            let mem =
              memResult && !memResult[0] && memResult[1] != null ? (memResult[1] as number) : null;

            let cardinality: number | null =
              sizeResult && !sizeResult[0] && sizeResult[1] != null ? (sizeResult[1] as number) : null;
            // The key changed type since the batch TYPE, so that type is stale.
            if (sizeResult?.[0]?.message.startsWith('WRONGTYPE')) keyType = null;
            // The key was deleted since the batch TYPE (TTL -2): report it as gone,
            // as a single pipeline did, not as its old type with size 0.
            if (ttlResult && !ttlResult[0] && ttlResult[1] === -2) {
              keyType = 'none';
              cardinality = null;
            }
            // Only FalkorDB's graph module registers the graphdata type, so TYPE
            // alone proves the GRAPH.* commands exist.
            if (keyType === 'graphdata') {
              const graph = await this.probeGraphKey(client, db, key);
              // A graph under 1 MB reads as 0 MB; keep MEMORY USAGE when larger.
              if (graph.memoryBytes !== null && (mem === null || graph.memoryBytes > mem)) {
                mem = graph.memoryBytes;
              }
              cardinality = graph.cardinality;
            }
            if (mem !== null) {
              stats.totalMemory += mem;
              if (mem > stats.maxMemory) stats.maxMemory = mem;
            }
            if (cardinality !== null) {
              stats.totalCardinality += cardinality;
              if (cardinality > stats.maxCardinality) stats.maxCardinality = cardinality;
            }

            const idle =
              idleResult && !idleResult[0] && idleResult[1] != null
                ? (idleResult[1] as number)
                : null;
            if (idle !== null) {
              stats.totalIdleTime += idle;
              if (idle > STALE_KEY_IDLE_SECONDS) {
                stats.staleCount = (stats.staleCount ?? 0) + 1;
              }
            }

            const freq =
              freqResult && !freqResult[0] && freqResult[1] != null
                ? (freqResult[1] as number)
                : null;
            if (freq !== null) {
              stats.accessFrequencies.push(freq);
            }

            const ttl = ttlResult?.[1] as number;
            if (ttl > 0) {
              stats.withTtl++;
              stats.ttlValues.push(ttl);
            } else {
              stats.withoutTtl++;
            }

            patternsMap.set(pattern, stats);

            keyDetails.push({
              keyName: key,
              keyType,
              cardinality,
              freqScore: freq,
              idleSeconds: idle,
              memoryBytes: mem,
              ttl: ttl ?? null,
            });
          } catch (err) {
            if (err instanceof KeyScanTimeoutError) throw err;
            this.logger.debug(`Failed to inspect key ${key}: ${err}`);
          }
        }
      }

      // Bound memory during a full-keyspace scan: keep only the keys that can
      // still surface as top-N hot / largest keys downstream.
      if (keyDetails.length >= KEY_DETAILS_PRUNE_AT) {
        keyDetails = pruneKeyDetails(keyDetails);
      }

      if (!options.fullScan && scanned >= options.sampleSize) break;
    } while (cursor !== '0');

    return {
      dbSize,
      scanned,
      patterns: Array.from(patternsMap.values()),
      keyDetails: pruneKeyDetails(keyDetails),
      db,
    };
  }

  /**
   * Memory, idle time or access frequency, TTL and size of each key, in one
   * round trip for the batch. One round trip per key made a scan of a server
   * 65 ms away take eleven minutes for ten thousand keys.
   */
  private async probeKeys(
    client: Valkey,
    keys: string[],
    types: (string | null)[],
  ): Promise<{ probes: KeyProbe[]; sentFreq: boolean }> {
    let sentFreq = this.keyScanUsesLfu;
    const sizeCommands = types.map((type) => (type ? SIZE_COMMAND_BY_TYPE.get(type) : undefined));
    const pipeline = client.pipeline();
    keys.forEach((key, i) => {
      pipeline.memory('USAGE', key);
      this.queueObjectProbe(pipeline, key, sentFreq);
      pipeline.ttl(key);
      const sizeCommand = sizeCommands[i];
      if (sizeCommand) pipeline.call(sizeCommand, key);
    });
    const results = (await pipeline.exec()) || [];
    abortOnCommandTimeout(results);

    let next = 0;
    const probes: KeyProbe[] = keys.map((_, i) => ({
      mem: results[next++],
      object: results[next++],
      ttl: results[next++],
      size: sizeCommands[i] ? results[next++] : undefined,
    }));
    // Set from the probe these keys sent, not by toggling, so concurrent
    // scans on one adapter can't flip it back.
    if (probes.some((probe) => isLfuPolicyMismatch(probe.object?.[0]))) {
      sentFreq = !sentFreq;
      this.keyScanUsesLfu = sentFreq;
      const retry = client.pipeline();
      for (const key of keys) this.queueObjectProbe(retry, key, sentFreq);
      // A retry that fails costs these keys their frequency, not the memory,
      // TTL and size already read.
      const retried = await retry.exec().then(
        (replies) => replies || [],
        (err: Error) => {
          this.logger.debug(`Failed to re-read OBJECT for ${keys.length} keys: ${err.message}`);
          return [];
        },
      );
      abortOnCommandTimeout(retried);
      probes.forEach((probe, i) => {
        probe.object = retried[i];
      });
    }
    return { probes, sentFreq };
  }

  private queueObjectProbe<P extends ReturnType<Valkey['pipeline']>>(
    pipeline: P,
    key: string,
    freq: boolean,
  ): P {
    if (freq) pipeline.object('FREQ', key);
    else pipeline.object('IDLETIME', key);
    return pipeline;
  }

  private async readKeyTypes(client: Valkey, keys: string[]): Promise<(string | null)[]> {
    if (keys.length === 0) return [];
    const pipeline = client.pipeline();
    for (const key of keys) pipeline.type(key);
    let results: Awaited<ReturnType<typeof pipeline.exec>>;
    try {
      results = await pipeline.exec();
    } catch (err) {
      // Scan the batch without size probes rather than losing the whole database.
      this.logger.debug(`Failed to read key types: ${err}`);
      return keys.map(() => null);
    }
    results = results || [];
    abortOnCommandTimeout(results);
    return keys.map((_, i) => {
      const result = results[i];
      return result && !result[0] && result[1] != null ? String(result[1]) : null;
    });
  }

  async getVectorIndexList(): Promise<string[]> {
    if (!this.capabilities?.hasVectorSearch) {
      throw new Error(
        'Vector search is not available on this connection (Search module not loaded)',
      );
    }
    try {
      const result = await this.client.call('FT._LIST');
      return (result as string[]) || [];
    } catch (error) {
      this.logger.error(
        `Failed to list vector indexes: ${error instanceof Error ? error.message : error}`,
      );
      throw error;
    }
  }

  async getVectorIndexInfo(indexName: string): Promise<VectorIndexInfo> {
    if (!this.capabilities?.hasVectorSearch) {
      throw new Error(
        'Vector search is not available on this connection (Search module not loaded)',
      );
    }
    if (!INDEX_NAME_RE.test(indexName)) {
      throw new Error(`Invalid index name: ${indexName}`);
    }
    try {
      const raw = (await this.client.call('FT.INFO', indexName)) as unknown[];
      return parseVectorIndexInfo(indexName, raw);
    } catch (error) {
      this.logger.error(
        `Failed to get vector index info for ${indexName}: ${error instanceof Error ? error.message : error}`,
      );
      throw error;
    }
  }

  async getHashFieldBuffer(key: string, field: string): Promise<Buffer | null> {
    return this.client.hgetBuffer(key, field);
  }

  async vectorSearch(
    indexName: string,
    vectorFieldName: string,
    queryVector: Buffer,
    k: number,
    filter?: string,
  ): Promise<VectorSearchResult[]> {
    if (!this.capabilities?.hasVectorSearch) {
      throw new Error(
        'Vector search is not available on this connection (Search module not loaded)',
      );
    }
    if (!INDEX_NAME_RE.test(indexName)) {
      throw new Error(`Invalid index name: ${indexName}`);
    }
    if (!FIELD_NAME_RE.test(vectorFieldName)) {
      throw new Error(`Invalid vector field name: ${vectorFieldName}`);
    }
    const sanitized = sanitizeFilter(filter);
    const prefix = sanitized ? `(${sanitized})` : '*';
    const result = (await this.client.call(
      'FT.SEARCH',
      indexName,
      `${prefix}=>[KNN ${k} @${vectorFieldName} $vec]`,
      'PARAMS',
      '2',
      'vec',
      queryVector,
      'DIALECT',
      '2',
    )) as unknown[];

    return parseVectorSearchResponse(result, vectorFieldName);
  }

  async textSearch(
    indexName: string,
    query: string,
    offset = 0,
    limit = 20,
  ): Promise<TextSearchResult> {
    if (!this.capabilities?.hasVectorSearch) {
      throw new Error(
        'Vector search is not available on this connection (Search module not loaded)',
      );
    }
    if (!INDEX_NAME_RE.test(indexName)) {
      throw new Error(`Invalid index name: ${indexName}`);
    }
    if (!query || query.length > 1024) {
      throw new Error('Query is required and must be under 1024 characters');
    }
    const clampedLimit = Math.min(Math.max(limit, 1), 100);
    const clampedOffset = Math.max(offset, 0);
    const args: string[] = [
      'FT.SEARCH',
      indexName,
      query,
      'LIMIT',
      String(clampedOffset),
      String(clampedLimit),
    ];
    // DIALECT 2 is needed for RediSearch modern query syntax but not supported by Valkey Search
    if (this.capabilities?.dbType === 'redis') {
      args.push('DIALECT', '2');
    }
    const raw = (await this.client.call(...(args as [string, ...string[]]))) as unknown[];
    return parseTextSearchResponse(raw);
  }

  async getTagValues(indexName: string, fieldName: string): Promise<string[]> {
    if (!this.capabilities?.hasVectorSearch) {
      throw new Error(
        'Vector search is not available on this connection (Search module not loaded)',
      );
    }
    if (!INDEX_NAME_RE.test(indexName)) {
      throw new Error(`Invalid index name: ${indexName}`);
    }
    if (!FIELD_NAME_RE.test(fieldName)) {
      throw new Error(`Invalid field name: ${fieldName}`);
    }
    // Try FT.TAGVALS first, then FT.SEARCH *, then give up
    try {
      const raw = await this.client.call('FT.TAGVALS', indexName, fieldName);
      return (raw as string[]) || [];
    } catch {
      // FT.TAGVALS not available — try FT.SEARCH * fallback
      try {
        const args: string[] = ['FT.SEARCH', indexName, '*', 'LIMIT', '0', '100'];
        if (this.capabilities?.dbType === 'redis') {
          args.push('DIALECT', '2');
        }
        const raw = (await this.client.call(...(args as [string, ...string[]]))) as unknown[];
        const result = parseTextSearchResponse(raw);
        const values = new Set<string>();
        for (const doc of result.results) {
          const v = doc.fields[fieldName];
          if (v) v.split(',').forEach((tag) => values.add(tag.trim()));
        }
        return [...values].sort();
      } catch {
        // Neither FT.TAGVALS nor FT.SEARCH * supported — return empty
        return [];
      }
    }
  }

  async getSearchConfig(pattern?: string): Promise<Record<string, string>> {
    if (!this.capabilities?.hasVectorSearch) {
      throw new Error(
        'Vector search is not available on this connection (Search module not loaded)',
      );
    }
    try {
      const raw = await this.client.call('FT.CONFIG', 'GET', pattern || '*');
      return parseSearchConfig(raw as unknown[]);
    } catch {
      // FT.CONFIG not available (e.g., Valkey Search) — return empty config
      return {};
    }
  }

  async profileSearch(indexName: string, query: string, limited = false): Promise<ProfileResult> {
    if (!this.capabilities?.hasVectorSearch) {
      throw new Error(
        'Vector search is not available on this connection (Search module not loaded)',
      );
    }
    if (!INDEX_NAME_RE.test(indexName)) {
      throw new Error(`Invalid index name: ${indexName}`);
    }
    if (!query || query.length > 1024) {
      throw new Error('Query is required and must be under 1024 characters');
    }
    try {
      const args: string[] = [indexName, 'SEARCH'];
      if (limited) args.push('LIMITED');
      args.push('QUERY', query);
      const raw = (await this.client.call('FT.PROFILE', ...args)) as unknown[];
      return parseProfileResponse(raw);
    } catch {
      // FT.PROFILE not available (e.g., Valkey Search)
      throw new Error('Query profiling (FT.PROFILE) is not available on this server');
    }
  }

  private async getCliClient(): Promise<Valkey> {
    if (this.cliClient) {
      return this.cliClient;
    }

    // After a tunnel drop, connectHost/connectPort are reset to the real
    // (possibly bastion-only) database endpoint. Building a CLI client now would
    // dial it directly and hang. Refuse until the tunnel is re-established.
    if (this.usesTunnel && !this.tunnelActive) {
      throw new Error(
        'SSH tunnel is not established; reconnect the connection before running CLI commands.',
      );
    }

    this.cliClient = this.createValkeyClient('BetterDB-CLI');
    // Same rotation pickup as the main client: re-read before the next dial.
    this.cliClient.on('reconnecting', () => this.refreshTlsMaterial(true));
    await this.cliClient.connect();
    this.logger.log('CLI client connected');
    return this.cliClient;
  }

  async call(command: string, args: string[], options?: { cli?: boolean }): Promise<unknown> {
    if (options?.cli) {
      const cli = await this.getCliClient();
      return cli.call(command, ...args);
    }
    return this.client.call(command, ...args);
  }

  getConnectionGeneration(): number {
    return this.connectionGeneration;
  }

  getServingEndpoint(): { host: string; port: number } | null {
    // Through a tunnel the socket peer is the local forwarder, not the node.
    // Before `ready` the socket may be open but the connection is not usable.
    if (this.usesTunnel || this._client?.status !== 'ready') return null;
    const { remoteAddress, remotePort } = this._client.stream ?? {};
    if (!remoteAddress || !remotePort) return null;
    return { host: remoteAddress.replace(/^::ffff:/, ''), port: remotePort };
  }

  getClient(): Valkey {
    // Callers copy `options.tls` onto per-node clients (cluster discovery), so
    // make sure it reflects the certificate files currently on disk.
    this.refreshTlsMaterial();
    // Throws a clear "connection not established" error (via the getter) rather
    // than handing back an undefined that blows up as a TypeError in the caller.
    return this.client;
  }
}
