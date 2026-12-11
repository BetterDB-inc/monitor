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

function entryKey(entry: SlowLogEntry): string {
  return [
    entry.timestamp,
    entry.duration,
    entry.id,
    entry.command.join(' '),
    entry.clientAddress,
    entry.clientName,
  ].join('\u0000');
}

/**
 * Stored entries are unique by id and source run id. Through a proxy, two
 * shards' entries can share both, so the run id gets a hash of the entry: the
 * shard's id is kept, two shards' entries no longer collide, and the same
 * entry read again is still the same row.
 */
export function proxyEntryRunId(runId: string | undefined, entry: SlowLogEntry): string {
  return `${runId ?? ''}:${createHash('sha1').update(entryKey(entry)).digest('hex').slice(0, 16)}`;
}

/** Remembers each poll's entries, to return only the ones the previous poll didn't have. */
export class ProxyLogEntries {
  private readonly seen = new Map<string, Set<string>>();

  /** Entries of this poll that weren't in the previous one, for this connection and log. */
  fresh<T extends SlowLogEntry>(connectionId: string, log: string, entries: T[]): T[] {
    const id = `${connectionId}\u0000${log}`;
    const previous = this.seen.get(id) ?? new Set<string>();
    this.seen.set(id, new Set(entries.map(entryKey)));
    return entries.filter((entry) => !previous.has(entryKey(entry)));
  }

  forget(connectionId: string): void {
    for (const id of this.seen.keys()) {
      if (id.startsWith(`${connectionId}\u0000`)) this.seen.delete(id);
    }
  }
}
