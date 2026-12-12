import { createHash } from 'crypto';
import type { DatabasePort, SlowLogEntry } from '../interfaces/database-port.interface';

/**
 * valkey-proxy merges SLOWLOG and COMMANDLOG from every shard into one list.
 * Each shard numbers its own entries, so ids repeat across shards and don't
 * say what is new. For a proxy connection an entry is told apart by its
 * content instead.
 */

/** True for a valkey-proxy connection; false while capabilities aren't known yet. */
export function isProxyClient(client: Pick<DatabasePort, 'getCapabilities'>): boolean {
  try {
    return client.getCapabilities?.().isProxy === true;
  } catch {
    return false;
  }
}

// JSON keeps each argument separate: `SET a b` and `SET "a b"` differ.
function entryKey(entry: SlowLogEntry): string {
  return JSON.stringify([
    entry.timestamp,
    entry.duration,
    entry.id,
    entry.command,
    entry.clientAddress,
    entry.clientName,
  ]);
}

function entryHash(entry: SlowLogEntry): string {
  return createHash('sha1').update(entryKey(entry)).digest('hex').slice(0, 16);
}

/**
 * Stored entries are unique by id and source run id. Through a proxy, two
 * shards' entries can share both, so the run id is a hash of the entry: the
 * shard's id is kept, two shards' entries no longer collide, and the same
 * entry read again is still the same row. The proxy's own run id is left out,
 * as it changes on a proxy restart while the shards' entries don't.
 */
export function proxyEntryRunId(entry: SlowLogEntry): string {
  return `proxy:${entryHash(entry)}`;
}

// The newest entries remembered per connection and log. Well above what one
// merged read returns (128), so a shard that misses a few polls and comes
// back with its older entries doesn't count them as new.
const REMEMBERED = 4096;

/** Remembers the entries already stored, to return only the ones that weren't. */
export class ProxyLogEntries {
  private readonly seen = new Map<string, Set<string>>();

  /** Entries of this poll that weren't stored before, for this connection and log. */
  fresh<T extends SlowLogEntry>(connectionId: string, log: string, entries: T[]): T[] {
    const seen = this.seen.get(`${connectionId}\u0000${log}`);
    return seen ? entries.filter((entry) => !seen.has(entryHash(entry))) : entries;
  }

  /** Called once the entries are saved, so a failed save is retried on the next poll. */
  stored(connectionId: string, log: string, entries: SlowLogEntry[]): void {
    const id = `${connectionId}\u0000${log}`;
    const seen = this.seen.get(id) ?? new Set<string>();
    for (const entry of entries) {
      const hash = entryHash(entry);
      seen.delete(hash);
      seen.add(hash);
    }
    // A Set iterates in insertion order: drop the oldest.
    for (const hash of seen) {
      if (seen.size <= REMEMBERED) break;
      seen.delete(hash);
    }
    this.seen.set(id, seen);
  }

  forget(connectionId: string): void {
    for (const id of this.seen.keys()) {
      if (id.startsWith(`${connectionId}\u0000`)) this.seen.delete(id);
    }
  }
}
