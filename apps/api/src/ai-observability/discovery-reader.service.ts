import { Injectable, Logger } from '@nestjs/common';
import {
  REGISTRY_KEY,
  heartbeatKeyFor,
  type AiHeartbeatState,
  type AiInstance,
  type AiInstanceKind,
  type AiInstanceMarker,
} from '@betterdb/shared';
import { ConnectionRegistry } from '../connections/connection-registry.service';
import { isAuthErrorReply } from '../common/utils/auth-error';
import { AiKeyRouter, NodeReadError, redirectOf, type KeyReader } from './ai-key-router.service';

const KNOWN_KINDS: ReadonlySet<string> = new Set<AiInstanceKind>([
  'agent_cache',
  'semantic_cache',
  'agent_memory',
  'retrieval',
]);

/**
 * Reads the shared `__betterdb:caches` discovery registry from a Valkey
 * connection and returns the AI cache / memory / retrieval instances registered
 * by our libraries, enriched with heartbeat liveness.
 *
 * This generalizes the agent-memory-only reader in
 * mcp/memory/mcp-memory.service.ts to every instance kind.
 */
@Injectable()
export class DiscoveryReaderService {
  private readonly logger = new Logger(DiscoveryReaderService.name);
  // What each reader was already told about a registry it could not read on
  // its cluster node: the causes, each logged once.
  private readonly noticed = new WeakMap<KeyReader, Set<string>>();
  // Why the last read of the registry through each reader failed.
  private readonly unread = new WeakMap<KeyReader, string>();
  // What was read of each registry's heartbeats, by the connection whose
  // registry it is (the seed, for a member reading the same database while
  // its seed is not connected), so it outlives a reconnect and a handover.
  private readonly registries = new Map<string, RegistryMemory>();
  // What each connection already logged about heartbeats it could not read.
  // Kept by connection, not registry: members reading at once can fail on
  // different heartbeats, and one's read must not make another's news again.
  private readonly logged = new Map<string, HeartbeatLog>();

  constructor(
    private readonly registry: ConnectionRegistry,
    private readonly keys: AiKeyRouter,
  ) {}

  /**
   * Discover all AI instances registered on the given connection. On a
   * cluster each key is read on the primary that owns its slot; a member a
   * cluster seed registered has none of its own, as the seed reads them.
   */
  async discover(connectionId?: string): Promise<AiInstance[]> {
    if (this.keys.ownedBySeed(connectionId)) {
      if (connectionId !== undefined) this.idle(connectionId);
      return [];
    }
    const client = this.registry.get(connectionId);
    const id = connectionId ?? this.registry.getDefaultId() ?? '';
    return this.discoverWithClient(this.keys.readerFor(connectionId, client), {
      connectionId: id,
      owner: this.keys.registryOwner(id) ?? id,
      database: this.keys.databaseOf(id),
    });
  }

  /** Drops what a removed connection kept of heartbeats. */
  forget(connectionId: string): void {
    this.registries.delete(connectionId);
    this.logged.delete(connectionId);
  }

  /**
   * Drops what a connection its seed reads for kept of its registry from when
   * it last read it itself, when that registry is the seed's: the seed keeps
   * it now, and it would come back stale once it reads on its own again. A
   * member in another database keeps its own, as no one else reads it. What
   * it logged stays, so a seed that keeps reconnecting does not make it log
   * each heartbeat it cannot read again every time; a heartbeat read while it
   * was idle is news again.
   */
  idle(connectionId: string): void {
    if (this.keys.registryOwner(connectionId) !== connectionId) {
      this.registries.delete(connectionId);
    }
    for (const noticed of this.logged.get(connectionId)?.noticed.values() ?? []) {
      noticed.idled = true;
    }
  }

  /**
   * Why the registry could not be read on this connection the last time, or
   * null when it was read: no instances does not mean none are registered.
   */
  unreadReason(connectionId?: string): string | null {
    if (this.keys.ownedBySeed(connectionId)) return null;
    const client = this.registry.get(connectionId);
    return this.unread.get(this.keys.readerFor(connectionId, client)) ?? null;
  }

  /**
   * Same as discover(), but against an explicit reader (used by the poller).
   * `connectionId` is the connection reading; `owner` the one whose registry
   * it reads (AiKeyRouter.registryOwner), which keeps the last heartbeats;
   * `database` the database it reads (AiKeyRouter.databaseOf).
   */
  async discoverWithClient(
    client: KeyReader,
    at: { connectionId: string; owner: string; database: number },
  ): Promise<AiInstance[]> {
    let fields: Record<string, string>;
    try {
      const raw = await client.call('HGETALL', [REGISTRY_KEY]);
      fields = parseHashReply(raw);
      // Read again: a later read that fails on its node is news once more.
      this.noticed.delete(client);
      this.unread.delete(client);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // The registry key hashes to whichever cluster node owns its slot. A
      // redirect that still reaches here was not followed: the connection
      // cannot dial that node (it goes through an agent), or the node is not
      // in the topology read. A read that failed on that node did not reach
      // it, or was denied there. Neither is an empty registry, so say so,
      // once for each cause instead of on every poll.
      const unread = unreadOnNode(err, message);
      this.unread.set(client, unread ? `it is on ${unread.node} (${message})` : message);
      if (unread) {
        const causes = this.noticed.get(client) ?? new Set<string>();
        if (!causes.has(unread.cause)) {
          this.noticed.set(client, causes.add(unread.cause));
          this.logger.log(
            `Discovery registry lives on ${unread.node} (${message}); AI instances are not discovered, which is not the same as none being registered`,
          );
        }
        return [];
      }
      this.logger.warn(`Failed to read discovery registry: ${message}`);
      return [];
    }

    const seen = this.registryOf(at.owner, at.database);
    const log = this.logOf(at.connectionId);
    // What it kept under its own id is stale while it reads its seed's.
    if (at.owner !== at.connectionId) this.registries.delete(at.connectionId);
    let redirected = false;
    const instances: AiInstance[] = [];
    for (const [field, value] of Object.entries(fields)) {
      const marker = safeParseMarker(value);
      if (marker === null || !KNOWN_KINDS.has(marker.type)) {
        continue;
      }
      const heartbeat = await this.readHeartbeat(client, seen, log, field, at.owner === at.connectionId);
      redirected ||= heartbeat.cause === 'redirect';
      instances.push({
        field,
        kind: marker.type as AiInstanceKind,
        name: marker.prefix,
        version: marker.version,
        capabilities: marker.capabilities ?? [],
        statsKey: marker.stats_key,
        indexName: marker.index_name,
        startedAt: marker.started_at,
        hostname: marker.hostname,
        alive: heartbeat.state === 'alive',
        heartbeat: heartbeat.state,
        ...(heartbeat.reason !== undefined && { heartbeatUnread: heartbeat.reason }),
        lastHeartbeat: heartbeat.lastHeartbeat,
        ...(heartbeat.lastSeen !== undefined && { lastSeenHeartbeat: heartbeat.lastSeen }),
      });
    }
    // A field gone from the registry has no heartbeat left to remember.
    for (const kept of [seen.heartbeats, log.noticed]) {
      for (const field of kept.keys()) {
        if (!Object.hasOwn(fields, field)) kept.delete(field);
      }
    }
    // Heartbeats on nodes the connection cannot read are news again once
    // a pass had none.
    if (!redirected) log.redirectNoticed = false;
    return instances;
  }

  // What was read of the owner's registry; afresh when the owner reads
  // another database than when it was kept, as that is another registry.
  private registryOf(owner: string, database: number): RegistryMemory {
    const known = this.registries.get(owner);
    if (known?.database === database) return known;
    const memory: RegistryMemory = { database, heartbeats: new Map() };
    this.registries.set(owner, memory);
    return memory;
  }

  private logOf(connectionId: string): HeartbeatLog {
    const known = this.logged.get(connectionId);
    if (known) return known;
    const log: HeartbeatLog = { noticed: new Map(), redirectNoticed: false };
    this.logged.set(connectionId, log);
    return log;
  }

  /**
   * Reads one heartbeat. Only a read that answered with no key is `expired`:
   * a read that failed says nothing about the instance, so it is `unknown`,
   * with the reason and the last heartbeat read before, and never fails
   * discovery.
   */
  private async readHeartbeat(
    client: KeyReader,
    seen: RegistryMemory,
    log: HeartbeatLog,
    field: string,
    byOwner: boolean,
  ): Promise<{
    state: AiHeartbeatState;
    lastHeartbeat?: string;
    lastSeen?: string;
    reason?: string;
    cause?: string;
  }> {
    const kept = seen.heartbeats.get(field) ?? { reads: 0 };
    seen.heartbeats.set(field, kept);
    let raw: unknown;
    try {
      raw = await client.call('GET', [heartbeatKeyFor(field)]);
    } catch (err) {
      const { cause, reason } = heartbeatUnread(err);
      this.noticeHeartbeat(log, field, cause, reason, kept.reads);
      return { state: 'unknown', reason, cause, lastSeen: kept.last };
    }
    // Only the owner's reads count: they are what makes a heartbeat a member
    // could not read news again for it after it was idle. Another member's
    // reads, while this one keeps failing, are not.
    if (byOwner) kept.reads++;
    log.noticed.delete(field);
    if (raw === null || raw === undefined) {
      kept.last = undefined;
      return { state: 'expired' };
    }
    kept.last = String(raw);
    return { state: 'alive', lastHeartbeat: kept.last };
  }

  // Logs a heartbeat that could not be read once for each cause, until this
  // connection reads it again, or the registry's owner (the seed) read it
  // while this one was idle (`reads` counts the owner's reads). Another
  // member reading it while this one keeps failing does not make it news
  // again. Heartbeats on nodes the connection cannot read at all
  // (through an agent) are logged once for the registry, not once for each.
  private noticeHeartbeat(
    log: HeartbeatLog,
    field: string,
    cause: string,
    reason: string,
    reads: number,
  ): void {
    if (cause === 'redirect') {
      if (log.redirectNoticed) return;
      log.redirectNoticed = true;
      this.logger.log(
        `Heartbeats of AI instances on cluster nodes this connection could not read are unknown, which is not the same as expired; the first is ${field}: ${reason}`,
      );
      return;
    }
    const known = log.noticed.get(field);
    const stale = known?.idled === true && known.reads !== reads;
    const noticed = known && !stale ? known : { reads, causes: new Set<string>() };
    noticed.idled = false;
    log.noticed.set(field, noticed);
    if (noticed.causes.has(cause)) return;
    noticed.causes.add(cause);
    this.logger.log(
      `Heartbeat of AI instance ${field} could not be read: ${reason}; its liveness is unknown, which is not the same as expired`,
    );
  }
}

interface RegistryMemory {
  // The database it was read in.
  database: number;
  // For each registry field: the last heartbeat read, if one was there, and
  // how many times the registry's owner read it.
  heartbeats: Map<string, { last?: string; reads: number }>;
}

interface HeartbeatLog {
  // The causes already logged for each heartbeat that cannot be read, the
  // owner's read count of it then, and whether the connection was idle since.
  noticed: Map<string, { reads: number; causes: Set<string>; idled?: boolean }>;
  // Whether heartbeats on nodes the connection cannot read were logged.
  redirectNoticed: boolean;
}

// Why a heartbeat could not be read, naming where the read failed, and the
// cause it is logged once for.
function heartbeatUnread(err: unknown): { cause: string; reason: string } {
  const message = (err instanceof Error ? err.message : String(err)).replace(/\.+$/, '');
  if (err instanceof NodeReadError && !err.answered && /timed out/i.test(message)) {
    return {
      cause: 'unreachable',
      reason: `it is on cluster node ${err.address}, which did not answer in time (${message})`,
    };
  }
  const unread = unreadOnNode(err, message);
  if (unread) return { cause: unread.cause, reason: `it is on ${unread.node} (${message})` };
  if (err instanceof NodeReadError) {
    return { cause: message, reason: `it is on cluster node ${err.address}, which answered: ${message}` };
  }
  return { cause: message, reason: `the read on this connection's own node failed (${message})` };
}

// Why a key (the registry, or a heartbeat) could not be read on the cluster
// node that holds it, or null for a failure of another kind (the connection's
// own node, or the key).
function unreadOnNode(err: unknown, message: string): { cause: string; node: string } | null {
  if (redirectOf(err)) {
    return { cause: 'redirect', node: 'a cluster node this connection could not read' };
  }
  if (!(err instanceof NodeReadError)) return null;
  if (!err.answered) {
    return {
      cause: 'unreachable',
      node: `cluster node ${err.address}, which this connection cannot reach`,
    };
  }
  if (!isAuthErrorReply(message)) return null;
  return { cause: 'denied', node: `cluster node ${err.address}, which denied the read` };
}

function safeParseMarker(value: string): AiInstanceMarker | null {
  try {
    const parsed = JSON.parse(value) as Partial<AiInstanceMarker>;
    if (typeof parsed.prefix !== 'string' || typeof parsed.type !== 'string') {
      return null;
    }
    return parsed as AiInstanceMarker;
  } catch {
    return null;
  }
}

/** Parse an HGETALL reply, which may be a flat array or an object depending on the client. */
function parseHashReply(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (Array.isArray(raw)) {
    for (let i = 0; i + 1 < raw.length; i += 2) {
      out[String(raw[i])] = String(raw[i + 1]);
    }
    return out;
  }
  if (raw !== null && typeof raw === 'object') {
    for (const [field, value] of Object.entries(raw as Record<string, unknown>)) {
      out[field] = String(value);
    }
  }
  return out;
}
