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
  // The last heartbeat each reader read for each registry field, kept to say
  // when it was last seen while it cannot be read.
  private readonly lastSeen = new WeakMap<KeyReader, Map<string, string>>();
  // Why each heartbeat could not be read the last time, by reader and field,
  // so a shard that stays down is logged once and not on every poll.
  private readonly heartbeatNoticed = new WeakMap<KeyReader, Map<string, string>>();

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
    return this.discoverWithClient(this.keys.readerFor(connectionId, client));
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

  /** Same as discover(), but against an explicit reader (used by the poller). */
  async discoverWithClient(client: KeyReader): Promise<AiInstance[]> {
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

    const instances: AiInstance[] = [];
    for (const [field, value] of Object.entries(fields)) {
      const marker = safeParseMarker(value);
      if (marker === null || !KNOWN_KINDS.has(marker.type)) {
        continue;
      }
      const heartbeat = await this.readHeartbeat(client, field);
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
    for (const seen of [this.lastSeen.get(client), this.heartbeatNoticed.get(client)]) {
      for (const field of seen?.keys() ?? []) {
        if (!Object.hasOwn(fields, field)) seen?.delete(field);
      }
    }
    return instances;
  }

  /**
   * Reads one heartbeat. Only a read that answered with no key is `expired`:
   * a read that failed says nothing about the instance, so it is `unknown`,
   * with the reason and the last heartbeat read before, and never fails
   * discovery.
   */
  private async readHeartbeat(
    client: KeyReader,
    field: string,
  ): Promise<{ state: AiHeartbeatState; lastHeartbeat?: string; lastSeen?: string; reason?: string }> {
    const seen = this.lastSeen.get(client) ?? new Map<string, string>();
    this.lastSeen.set(client, seen);
    let raw: unknown;
    try {
      raw = await client.call('GET', [heartbeatKeyFor(field)]);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const unread = unreadOnNode(err, message);
      const reason = unread ? `it is on ${unread.node} (${message})` : message;
      this.noticeHeartbeat(client, field, unread?.cause ?? message, reason);
      return { state: 'unknown', reason, lastSeen: seen.get(field) };
    }
    this.heartbeatNoticed.get(client)?.delete(field);
    if (raw === null || raw === undefined) {
      seen.delete(field);
      return { state: 'expired' };
    }
    seen.set(field, String(raw));
    return { state: 'alive', lastHeartbeat: String(raw) };
  }

  // Logs a heartbeat that could not be read, once for each cause in a row.
  private noticeHeartbeat(client: KeyReader, field: string, cause: string, reason: string): void {
    const noticed = this.heartbeatNoticed.get(client) ?? new Map<string, string>();
    this.heartbeatNoticed.set(client, noticed);
    if (noticed.get(field) === cause) return;
    noticed.set(field, cause);
    this.logger.log(
      `Heartbeat of AI instance ${field} could not be read: ${reason}; its liveness is unknown, which is not the same as expired`,
    );
  }
}

// Why the registry could not be read on the cluster node that holds it, or
// null for a failure of another kind (the connection's own node, or the key).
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
