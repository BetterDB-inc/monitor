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
  // What was seen of the heartbeats of each cluster's registry, by the
  // connection whose registry it is (the seed, for a member reading while its
  // seed is not connected), so it outlives a reconnect and a handover.
  private readonly heartbeats = new Map<string, HeartbeatMemory>();
  // The same for a reader read with no connection.
  private readonly readerHeartbeats = new WeakMap<KeyReader, HeartbeatMemory>();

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
    if (this.keys.ownedBySeed(connectionId)) return [];
    const client = this.registry.get(connectionId);
    return this.discoverWithClient(
      this.keys.readerFor(connectionId, client),
      this.keys.registryOwner(connectionId) ?? undefined,
    );
  }

  /** Drops what was seen of the heartbeats of a removed connection's registry. */
  forget(connectionId: string): void {
    this.heartbeats.delete(connectionId);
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
   * `owner` is the connection whose registry this is, which keeps the
   * heartbeats seen; without one, the reader keeps them.
   */
  async discoverWithClient(client: KeyReader, owner?: string): Promise<AiInstance[]> {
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

    const memory = this.memoryOf(client, owner);
    let redirected = false;
    const instances: AiInstance[] = [];
    for (const [field, value] of Object.entries(fields)) {
      const marker = safeParseMarker(value);
      if (marker === null || !KNOWN_KINDS.has(marker.type)) {
        continue;
      }
      const heartbeat = await this.readHeartbeat(client, memory, field);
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
    for (const seen of [memory.lastSeen, memory.noticed]) {
      for (const field of seen.keys()) {
        if (!Object.hasOwn(fields, field)) seen.delete(field);
      }
    }
    // Heartbeats on nodes the connection cannot read are news again once
    // a pass had none.
    if (!redirected) memory.redirectNoticed = false;
    return instances;
  }

  private memoryOf(client: KeyReader, owner: string | undefined): HeartbeatMemory {
    const known = owner === undefined ? this.readerHeartbeats.get(client) : this.heartbeats.get(owner);
    if (known) return known;
    const memory: HeartbeatMemory = { lastSeen: new Map(), noticed: new Map(), redirectNoticed: false };
    if (owner === undefined) this.readerHeartbeats.set(client, memory);
    else this.heartbeats.set(owner, memory);
    return memory;
  }

  /**
   * Reads one heartbeat. Only a read that answered with no key is `expired`:
   * a read that failed says nothing about the instance, so it is `unknown`,
   * with the reason and the last heartbeat read before, and never fails
   * discovery.
   */
  private async readHeartbeat(
    client: KeyReader,
    memory: HeartbeatMemory,
    field: string,
  ): Promise<{
    state: AiHeartbeatState;
    lastHeartbeat?: string;
    lastSeen?: string;
    reason?: string;
    cause?: string;
  }> {
    let raw: unknown;
    try {
      raw = await client.call('GET', [heartbeatKeyFor(field)]);
    } catch (err) {
      const { cause, reason } = heartbeatUnread(err);
      this.noticeHeartbeat(memory, field, cause, reason);
      return { state: 'unknown', reason, cause, lastSeen: memory.lastSeen.get(field) };
    }
    memory.noticed.delete(field);
    if (raw === null || raw === undefined) {
      memory.lastSeen.delete(field);
      return { state: 'expired' };
    }
    memory.lastSeen.set(field, String(raw));
    return { state: 'alive', lastHeartbeat: String(raw) };
  }

  // Logs a heartbeat that could not be read once for each cause, until it is
  // read again. Heartbeats on nodes the connection cannot read at all (through
  // an agent) are logged once for the registry, not once for each.
  private noticeHeartbeat(memory: HeartbeatMemory, field: string, cause: string, reason: string): void {
    if (cause === 'redirect') {
      if (memory.redirectNoticed) return;
      memory.redirectNoticed = true;
      this.logger.log(
        `Heartbeats of AI instances on cluster nodes this connection could not read are unknown, which is not the same as expired; the first is ${field}: ${reason}`,
      );
      return;
    }
    const causes = memory.noticed.get(field) ?? new Set<string>();
    if (causes.has(cause)) return;
    memory.noticed.set(field, causes.add(cause));
    this.logger.log(
      `Heartbeat of AI instance ${field} could not be read: ${reason}; its liveness is unknown, which is not the same as expired`,
    );
  }
}

interface HeartbeatMemory {
  // The last heartbeat read for each registry field, to say when it was last
  // seen while it cannot be read.
  lastSeen: Map<string, string>;
  // The causes already logged for each heartbeat that cannot be read.
  noticed: Map<string, Set<string>>;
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
