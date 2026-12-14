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
  ClusterNode,
  ClusterShard,
  SlotStats,
  ConfigGetResponse,
  VectorIndexInfo,
  VectorSearchResult,
  TextSearchResult,
  ProfileResult,
  SentinelNodeInfo,
} from '../types/metrics.types';
import type { KeyAnalyticsOptions, KeyAnalyticsResult } from '@betterdb/shared';

// Re-export types that are commonly needed alongside DatabasePort
export { SlowLogEntry, CommandLogEntry, CommandLogType };
import type Valkey from 'iovalkey';

export interface DatabaseCapabilities {
  dbType: 'valkey' | 'redis';
  version: string;
  hasCommandLog: boolean;
  hasSlotStats: boolean;
  hasClusterSlotStats: boolean;
  hasLatencyMonitor: boolean;
  hasAclLog: boolean;
  hasMemoryDoctor: boolean;
  hasConfig: boolean;
  hasVectorSearch: boolean;
  clusterEnabled?: boolean;
  clusterProbeFailed?: boolean;
  /**
   * True when the server reported it was running in Sentinel mode at connect time
   * (INFO `server_mode`/`redis_mode`/`valkey_mode` == 'sentinel'). Optional so
   * existing capability constructors and mocks need no change; absent is treated as
   * not-a-Sentinel. Lets a Sentinel that is already wedged when we poll still be
   * recognized without a fresh INFO.
   */
  isSentinel?: boolean;
  /** True when the server is valkey-proxy (INFO server has `proxy_version`). */
  isProxy?: boolean;
}

export interface DatabasePort {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  isConnected(): boolean;
  sampleVersion?(): number | null;
  getActiveDbIndex?(): number;
  ping(): Promise<boolean>;
  pingOnNewConnection?(timeoutMs: number): Promise<boolean>;
  reconnectClient?(): Promise<void>;
  getInfo(sections?: string[]): Promise<Record<string, unknown>>;
  getCapabilities(): DatabaseCapabilities;
  refreshCapabilities?(): Promise<void>;
  getInfoParsed(sections?: string[]): Promise<InfoResponse>;
  getSlowLog(
    count?: number,
    excludeClientName?: string,
    startTime?: number,
    endTime?: number,
  ): Promise<SlowLogEntry[]>;
  getSlowLogLength(): Promise<number>;
  resetSlowLog(): Promise<void>;
  getCommandLog(count?: number, type?: CommandLogType): Promise<CommandLogEntry[]>;
  getCommandLogLength(type?: CommandLogType): Promise<number>;
  resetCommandLog(type?: CommandLogType): Promise<void>;
  getLatestLatencyEvents(): Promise<LatencyEvent[]>;
  getLatencyHistory(eventName: string): Promise<LatencyHistoryEntry[]>;
  getLatencyHistogram(commands?: string[]): Promise<Record<string, LatencyHistogram>>;
  resetLatencyEvents(eventName?: string): Promise<void>;
  getLatencyDoctor(): Promise<string>;
  getMemoryStats(): Promise<MemoryStats>;
  getMemoryDoctor(): Promise<string>;
  getClients(filters?: ClientFilters): Promise<ClientInfo[]>;
  getClientById(id: string): Promise<ClientInfo | null>;
  killClient(filters: ClientFilters): Promise<number>;
  getAclLog(count?: number): Promise<AclLogEntry[]>;
  resetAclLog(): Promise<void>;
  getAclUsers(): Promise<string[]>;
  getAclList(): Promise<string[]>;
  getRole(): Promise<RoleInfo>;
  getClusterInfo(): Promise<Record<string, string>>;
  getClusterNodes(): Promise<ClusterNode[]>;
  getClusterShards(): Promise<ClusterShard[]>;
  getSentinelMasters(): Promise<SentinelNodeInfo[]>;
  getSentinelReplicas(masterName: string): Promise<SentinelNodeInfo[]>;
  getSentinelPeers(masterName: string): Promise<SentinelNodeInfo[]>;
  getClusterSlotStats(orderBy?: 'key-count' | 'cpu-usec', limit?: number): Promise<SlotStats>;
  getConfigValue(parameter: string): Promise<string | null>;
  getConfigValues(pattern: string): Promise<ConfigGetResponse>;
  getDbSize(): Promise<number>;
  getLastSaveTime(): Promise<number>;
  /**
   * One result per scanned logical database. Adapters that can discover
   * sibling databases (via `INFO keyspace`) scan every non-empty one; others
   * return a single result for the connected database.
   */
  collectKeyAnalytics(options: KeyAnalyticsOptions): Promise<KeyAnalyticsResult[]>;
  getVectorIndexList(): Promise<string[]>;
  getVectorIndexInfo(indexName: string): Promise<VectorIndexInfo>;
  getHashFieldBuffer(key: string, field: string): Promise<Buffer | null>;
  vectorSearch(
    indexName: string,
    vectorFieldName: string,
    queryVector: Buffer,
    k: number,
    filter?: string,
  ): Promise<VectorSearchResult[]>;
  textSearch(
    indexName: string,
    query: string,
    offset?: number,
    limit?: number,
  ): Promise<TextSearchResult>;
  getTagValues(indexName: string, fieldName: string): Promise<string[]>;
  getSearchConfig(pattern?: string): Promise<Record<string, string>>;
  profileSearch(indexName: string, query: string, limited?: boolean): Promise<ProfileResult>;
  call(command: string, args: string[], options?: { cli?: boolean }): Promise<unknown>;
  getClient(): Valkey;
  /**
   * The node the connection's socket is attached to. A hostname that resolves
   * to several nodes (a Kubernetes headless Service) lands on any of them and
   * moves on reconnect. Null when not connected or when the remote address does
   * not identify the node (SSH tunnel).
   */
  getServingEndpoint?(): { host: string; port: number } | null;
  /**
   * Bumped every time the connection's socket is (re)established. Two equal
   * readings mean every command between them ran on the same socket, so on the
   * same server process.
   */
  getConnectionGeneration?(): number;
  /**
   * The SSH host-key fingerprint observed on connect when none was pinned
   * (trust-on-first-use). Present only on adapters that support SSH tunnels.
   */
  getObservedHostKeyFingerprint?(): string | undefined;
  /**
   * ACL user the server reported for the live session (`ACL WHOAMI`), when the
   * adapter probed it on connect. Lets a certificate-mapped identity be verified.
   */
  getAuthenticatedUser?(): string | undefined;
}
