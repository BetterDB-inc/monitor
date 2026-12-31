// Types for the AI Cache & Memory observability feature.
//
// Our AI libraries (@betterdb/agent-cache, semantic-cache, agent-memory,
// retrieval) register themselves in the Valkey discovery registry hash
// `__betterdb:caches` and refresh a per-instance heartbeat key. Monitor reads
// these to enumerate and observe them. Registry/heartbeat key constants live in
// ../utils/discovery-protocol (REGISTRY_KEY, heartbeatKeyFor). See
// docs/design/ai-cache-memory-observability.md.

export type AiInstanceKind =
  | 'agent_cache'
  | 'semantic_cache'
  | 'agent_memory'
  | 'retrieval';

/** Raw marker JSON as written by the libraries into `__betterdb:caches`. */
export interface AiInstanceMarker {
  type: string; // one of AiInstanceKind (string on the wire)
  prefix: string; // the library `name` (key namespace)
  version: string;
  protocol_version?: number;
  capabilities?: string[];
  stats_key?: string;
  index_name?: string;
  started_at?: string;
  pid?: number;
  hostname?: string;
}

/** Normalized instance as surfaced by Monitor. */
export interface AiInstance {
  /** Registry field / marker id, e.g. `myapp` or `myapp:mem`. Also the heartbeat suffix. */
  field: string;
  kind: AiInstanceKind;
  /** Library `name` / key namespace. */
  name: string;
  version: string;
  capabilities: string[];
  statsKey?: string;
  indexName?: string;
  startedAt?: string;
  hostname?: string;
  /**
   * True when a fresh heartbeat key exists. False both when it expired and
   * when it could not be read: check `heartbeat` before acting on a false.
   */
  alive: boolean;
  /**
   * `expired` only when the heartbeat key was read and is gone; `unknown` when
   * it could not be read (its node unreachable, a redirect not followed, the
   * read denied). Nothing should treat `unknown` as `expired`.
   */
  heartbeat: AiHeartbeatState;
  /** Why the heartbeat could not be read; set only when `heartbeat` is `unknown`. */
  heartbeatUnread?: string;
  /** ISO timestamp from the heartbeat key; set only when `heartbeat` is `alive`. */
  lastHeartbeat?: string;
  /**
   * When `heartbeat` is `unknown`: the timestamp of the last heartbeat the
   * monitor read for this registry (a member reading its seed's database
   * shares the seed's), if it holds one. It holds none after it restarts,
   * after it read the heartbeat as expired, once the instance left the
   * registry, or once the connection whose registry it is was removed. It
   * may be old.
   */
  lastSeenHeartbeat?: string;
}

export type AiHeartbeatState = 'alive' | 'expired' | 'unknown';

// ---- Phase 1 storage: ai_cache_samples time series ----

/** One polled sample of an AI instance's Valkey-side stats. */
export interface StoredAiCacheSample {
  id: string;
  connectionId: string;
  /** Registry field (unique per instance within a connection). */
  instanceField: string;
  instanceName: string;
  kind: AiInstanceKind;
  timestamp: number;
  /** Cumulative counters (from the stats hash) at sample time. */
  hits: number;
  misses: number;
  /** Cumulative lifetime hit rate: hits / (hits + misses). Null only when there is no traffic. */
  hitRate: number | null;
  costSavedMicros: number;
  evictions: number;
  /** Item / doc count from FT.INFO (memory + retrieval), else null. */
  items: number | null;
  /** Index memory size in bytes from FT.INFO, else null. */
  indexBytes: number | null;
  /** Current recall/similarity threshold from the config hash, else null. */
  threshold: number | null;
  /** Kind-specific extras (per-tool breakdown, similarity summary) as JSON. */
  extra: string | null;
}

export interface AiCacheHistoryQueryOptions {
  connectionId?: string;
  instanceField?: string;
  kind?: AiInstanceKind;
  startTime?: number;
  endTime?: number;
  limit?: number;
}
