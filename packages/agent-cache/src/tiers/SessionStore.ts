import type { Valkey } from '../types';
import type { Telemetry } from '../telemetry';
import { ValkeyCommandError } from '../errors';
import { escapeGlobPattern } from '../utils';
import { clusterScan } from '../cluster';
import {
  fieldFromSessionKey,
  fieldScanPrefixes,
  keyBelongsToThread,
  legacyThreadPrefix,
  nestedLegacyChildSegmentsInBatch,
  scanPatternsForThread,
  sessionPrefixForThread,
  threadIdSegment,
  threadUsesEscapedSegment,
} from '../session-thread-encoding';

export interface SessionStoreConfig {
  client: Valkey;
  name: string;
  defaultTtl: number | undefined;
  tierTtl: number | undefined;
  telemetry: Telemetry;
  statsKey: string;
  /** Called on request hot paths to let analytics emit due snapshots (serverless). */
  onActivity?: () => void;
}

// Simple LRU tracker for active sessions (bounded to prevent memory leaks).
// Note: Eviction is O(n) but n is bounded at maxSize (default 10k entries).
// For typical agent workloads this is acceptable (~1-2ms worst case).
// A proper LRU with doubly-linked list would add complexity without meaningful benefit.
export class SessionTracker {
  private readonly maxSize: number;
  private readonly seen: Map<string, number> = new Map();

  constructor(maxSize: number = 10000) {
    this.maxSize = maxSize;
  }

  /**
   * Track a thread. Returns { isNew: true, evicted: string } if newly tracked
   * (and optionally which thread was evicted to make room).
   * Returns { isNew: false } if already tracked.
   */
  add(threadId: string): { isNew: boolean; evicted?: string } {
    if (this.seen.has(threadId)) {
      // Update access time for LRU
      this.seen.set(threadId, Date.now());
      return { isNew: false };
    }

    let evicted: string | undefined;

    // Evict oldest if at capacity (O(n) scan, bounded at maxSize)
    if (this.seen.size >= this.maxSize) {
      let oldestKey: string | undefined;
      let oldestTime = Infinity;
      for (const [key, time] of this.seen) {
        if (time < oldestTime) {
          oldestTime = time;
          oldestKey = key;
        }
      }
      if (oldestKey) {
        this.seen.delete(oldestKey);
        evicted = oldestKey;
      }
    }

    this.seen.set(threadId, Date.now());
    return { isNew: true, evicted };
  }

  remove(threadId: string): boolean {
    return this.seen.delete(threadId);
  }

  /**
   * Reset the tracker, clearing all tracked sessions.
   * Returns the number of sessions that were being tracked.
   */
  reset(): number {
    const count = this.seen.size;
    this.seen.clear();
    return count;
  }
}

export class SessionStore {
  private readonly client: Valkey;
  private readonly name: string;
  private readonly defaultTtl: number | undefined;
  private readonly tierTtl: number | undefined;
  private readonly telemetry: Telemetry;
  private readonly statsKey: string;
  private readonly sessionTracker: SessionTracker;
  private readonly onActivity: (() => void) | undefined;

  constructor(config: SessionStoreConfig) {
    this.client = config.client;
    this.name = config.name;
    this.defaultTtl = config.defaultTtl;
    this.tierTtl = config.tierTtl;
    this.telemetry = config.telemetry;
    this.statsKey = config.statsKey;
    this.sessionTracker = new SessionTracker();
    this.onActivity = config.onActivity;
  }

  private buildKey(threadId: string, field: string): string {
    return `${this.name}:session:${threadIdSegment(threadId)}:${field}`;
  }

  private legacyBuildKey(threadId: string, field: string): string {
    return `${legacyThreadPrefix(this.name, threadId)}${field}`;
  }

  async get(threadId: string, field: string): Promise<string | null> {
    this.onActivity?.();
    const startTime = Date.now();

    return this.telemetry.tracer.startActiveSpan('agent_cache.session.get', async (span) => {
      try {
        const key = this.buildKey(threadId, field);

        span.setAttribute('cache.key', key);
        span.setAttribute('cache.thread_id', threadId);
        span.setAttribute('cache.field', field);

        let value: string | null;
        let hitKey = key;
        try {
          value = await this.client.get(key);
          if (value === null && threadUsesEscapedSegment(threadId)) {
            const legacyKey = this.legacyBuildKey(threadId, field);
            value = await this.client.get(legacyKey);
            if (value !== null) {
              hitKey = legacyKey;
            }
          }
        } catch (err) {
          throw new ValkeyCommandError('GET', err);
        }

        const duration = (Date.now() - startTime) / 1000;
        this.telemetry.metrics.operationDuration
          .labels(this.name, 'session', 'get')
          .observe(duration);

        // Record read for all operations (hits and misses)
        try {
          await this.client.hincrby(this.statsKey, 'session:reads', 1);
        } catch {
          // Stats update failure should not break the cache
        }

        if (value !== null) {
          const ttl = this.tierTtl ?? this.defaultTtl;
          if (ttl !== undefined) {
            try {
              await this.client.expire(hitKey, ttl);
            } catch {
              // TTL refresh failure should not break the read
            }
          }
        }

        span.setAttribute('cache.hit', value !== null);
        span.end();

        return value;
      } catch (err) {
        span.recordException(err as Error);
        span.end();
        throw err;
      }
    });
  }

  async set(threadId: string, field: string, value: string, ttl?: number): Promise<void> {
    this.onActivity?.();
    const startTime = Date.now();

    return this.telemetry.tracer.startActiveSpan('agent_cache.session.set', async (span) => {
      try {
        const key = this.buildKey(threadId, field);

        span.setAttribute('cache.key', key);
        span.setAttribute('cache.thread_id', threadId);
        span.setAttribute('cache.field', field);

        // Use SET with EX option for atomic set+expire to prevent orphaned keys
        const effectiveTtl = ttl ?? this.tierTtl ?? this.defaultTtl;
        try {
          if (effectiveTtl !== undefined) {
            await this.client.set(key, value, 'EX', effectiveTtl);
          } else {
            await this.client.set(key, value);
          }
          if (threadUsesEscapedSegment(threadId)) {
            try {
              await this.client.del(this.legacyBuildKey(threadId, field));
            } catch {
              // Stale legacy removal must not fail the write.
            }
          }
        } catch (err) {
          throw new ValkeyCommandError('SET', err);
        }

        // Record write
        try {
          await this.client.hincrby(this.statsKey, 'session:writes', 1);
        } catch {
          // Stats update failure should not break the cache
        }

        // Track active session (increment gauge on first write per thread)
        const { isNew, evicted } = this.sessionTracker.add(threadId);
        if (isNew) {
          this.telemetry.metrics.activeSessions
            .labels(this.name)
            .inc();
        }
        // Decrement gauge if a session was evicted to make room
        if (evicted) {
          this.telemetry.metrics.activeSessions
            .labels(this.name)
            .dec();
        }

        // Track stored bytes
        const byteLength = Buffer.byteLength(value, 'utf8');
        this.telemetry.metrics.storedBytes
          .labels(this.name, 'session')
          .inc(byteLength);

        const duration = (Date.now() - startTime) / 1000;
        this.telemetry.metrics.operationDuration
          .labels(this.name, 'session', 'set')
          .observe(duration);

        span.setAttribute('cache.ttl', effectiveTtl ?? -1);
        span.setAttribute('cache.bytes', byteLength);
        span.end();
      } catch (err) {
        span.recordException(err as Error);
        span.end();
        throw err;
      }
    });
  }

  async getAll(threadId: string): Promise<Record<string, string>> {
    return this.telemetry.tracer.startActiveSpan('agent_cache.session.getAll', async (span) => {
      try {
        span.setAttribute('cache.thread_id', threadId);

        const result: Record<string, string> = {};
        const ttl = this.tierTtl ?? this.defaultTtl;
        const scannedEntries: Array<{ key: string; nodeClient: Valkey }> = [];

        for (const pattern of scanPatternsForThread(this.name, threadId, escapeGlobPattern)) {
          await clusterScan(this.client, pattern, async (keys, nodeClient) => {
            for (const key of keys) {
              scannedEntries.push({ key, nodeClient });
            }
          });
        }

        const nestedChildren = nestedLegacyChildSegmentsInBatch(
          scannedEntries.map((entry) => entry.key),
          this.name,
          threadId,
        );
        const byNode = new Map<Valkey, string[]>();
        for (const { key, nodeClient } of scannedEntries) {
          if (!keyBelongsToThread(key, this.name, threadId, nestedChildren)) {
            continue;
          }
          const list = byNode.get(nodeClient);
          if (list) {
            list.push(key);
          } else {
            byNode.set(nodeClient, [key]);
          }
        }

        for (const [nodeClient, ownedKeys] of byNode) {
          const getPipeline = nodeClient.pipeline();
          for (const key of ownedKeys) getPipeline.get(key);

          let getResults: Array<[Error | null, string | null]>;
          try {
            getResults = await getPipeline.exec() as Array<[Error | null, string | null]>;
          } catch (err) {
            throw new ValkeyCommandError('GET', err);
          }

          const keysToRefresh: string[] = [];
          for (let i = 0; i < ownedKeys.length; i++) {
            const [err, value] = getResults[i];
            if (err || value === null) continue;
            const field = fieldFromSessionKey(ownedKeys[i], this.name, threadId, nestedChildren);
            if (field === null || Object.hasOwn(result, field)) continue;
            result[field] = value;
            keysToRefresh.push(ownedKeys[i]);
          }

          if (ttl !== undefined && keysToRefresh.length > 0) {
            const expPipeline = nodeClient.pipeline();
            for (const key of keysToRefresh) expPipeline.expire(key, ttl);
            try {
              await expPipeline.exec();
            } catch {
              // TTL refresh failure should not break the read
            }
          }
        }

        span.setAttribute('cache.field_count', Object.keys(result).length);
        span.end();

        return result;
      } catch (err) {
        span.recordException(err as Error);
        span.end();
        throw err;
      }
    });
  }

  /**
   * Scan for session fields matching a prefix within a thread.
   * Unlike getAll(), this does NOT refresh TTL on matched keys (no sliding window side effect).
   * Useful when callers only need a subset of fields and don't want to extend TTL on unrelated data.
   */
  async scanFieldsByPrefix(threadId: string, fieldPrefix: string): Promise<Record<string, string>> {
    const result: Record<string, string> = {};

    const patterns = scanPatternsForThread(this.name, threadId, escapeGlobPattern).map((p) =>
      p.replace(/:\*$/, () => `:${escapeGlobPattern(fieldPrefix)}*`),
    );
    const prefixes = fieldScanPrefixes(this.name, threadId, fieldPrefix);
    const scannedEntries: Array<{ key: string; nodeClient: Valkey }> = [];

    for (const pattern of patterns) {
      await clusterScan(this.client, pattern, async (keys, nodeClient) => {
        for (const key of keys) {
          scannedEntries.push({ key, nodeClient });
        }
      });
    }

    const nestedChildren = nestedLegacyChildSegmentsInBatch(
      scannedEntries.map((entry) => entry.key),
      this.name,
      threadId,
    );
    const byNode = new Map<Valkey, string[]>();
    for (const { key, nodeClient } of scannedEntries) {
      if (
        !prefixes.some((prefix) => key.startsWith(prefix)) ||
        !keyBelongsToThread(key, this.name, threadId, nestedChildren)
      ) {
        continue;
      }
      const list = byNode.get(nodeClient);
      if (list) {
        list.push(key);
      } else {
        byNode.set(nodeClient, [key]);
      }
    }

    for (const [nodeClient, ownedKeys] of byNode) {
      const pipeline = nodeClient.pipeline();
      for (const key of ownedKeys) pipeline.get(key);

      let getResults: Array<[Error | null, string | null]>;
      try {
        getResults = await pipeline.exec() as Array<[Error | null, string | null]>;
      } catch (err) {
        throw new ValkeyCommandError('GET', err);
      }

      for (let i = 0; i < ownedKeys.length; i++) {
        const [err, value] = getResults[i];
        if (err || value === null) continue;
        const field = fieldFromSessionKey(ownedKeys[i], this.name, threadId, nestedChildren);
        if (field === null || !field.startsWith(fieldPrefix) || Object.hasOwn(result, field)) continue;
        result[field] = value;
      }
    }

    return result;
  }

  async delete(threadId: string, field: string): Promise<boolean> {
    const key = this.buildKey(threadId, field);

    try {
      let deleted = await this.client.del(key);
      if (threadUsesEscapedSegment(threadId)) {
        deleted += await this.client.del(this.legacyBuildKey(threadId, field));
      }
      return deleted > 0;
    } catch (err) {
      throw new ValkeyCommandError('DEL', err);
    }
  }

  async destroyThread(threadId: string): Promise<number> {
    return this.telemetry.tracer.startActiveSpan('agent_cache.session.destroyThread', async (span) => {
      try {
        span.setAttribute('cache.thread_id', threadId);

        let deletedCount = 0;
        const scannedEntries: Array<{ key: string; nodeClient: Valkey }> = [];

        for (const pattern of scanPatternsForThread(this.name, threadId, escapeGlobPattern)) {
          await clusterScan(this.client, pattern, async (keys, nodeClient) => {
            for (const key of keys) {
              scannedEntries.push({ key, nodeClient });
            }
          });
        }

        const nestedChildren = nestedLegacyChildSegmentsInBatch(
          scannedEntries.map((entry) => entry.key),
          this.name,
          threadId,
        );
        const byNode = new Map<Valkey, string[]>();
        const seen = new Set<string>();
        for (const { key, nodeClient } of scannedEntries) {
          if (seen.has(key) || !keyBelongsToThread(key, this.name, threadId, nestedChildren)) {
            continue;
          }
          seen.add(key);
          const list = byNode.get(nodeClient);
          if (list) {
            list.push(key);
          } else {
            byNode.set(nodeClient, [key]);
          }
        }

        for (const [nodeClient, ownedKeys] of byNode) {
          const pipeline = nodeClient.pipeline();
          for (const key of ownedKeys) pipeline.del(key);
          let delResults: Array<[Error | null, number]>;
          try {
            delResults = await pipeline.exec() as Array<[Error | null, number]>;
          } catch (err) {
            throw new ValkeyCommandError('DEL', err);
          }
          for (const [err, count] of delResults) {
            if (err) throw new ValkeyCommandError('DEL', err);
            deletedCount += count ?? 0;
          }
        }

        // Decrement active sessions gauge
        if (this.sessionTracker.remove(threadId)) {
          this.telemetry.metrics.activeSessions
            .labels(this.name)
            .dec();
        }

        span.setAttribute('cache.deleted_count', deletedCount);
        span.end();

        return deletedCount;
      } catch (err) {
        span.recordException(err as Error);
        span.end();
        throw err;
      }
    });
  }

  /**
   * Reset the in-memory session tracker and decrement the gauge.
   * Called by AgentCache.flush() to synchronize in-memory state with Valkey.
   */
  resetTracker(): void {
    this.sessionTracker.reset();
    // Use set(0) rather than dec(count) — the gauge may have drifted from
    // evictions or process restarts, and dec() doesn't clamp at zero.
    this.telemetry.metrics.activeSessions
      .labels(this.name)
      .set(0);
  }

  async touch(threadId: string): Promise<void> {
    return this.telemetry.tracer.startActiveSpan('agent_cache.session.touch', async (span) => {
      try {
        span.setAttribute('cache.thread_id', threadId);

        const ttl = this.tierTtl ?? this.defaultTtl;

        if (ttl === undefined) {
          span.end();
          return;
        }

        let touchedCount = 0;
        const scannedEntries: Array<{ key: string; nodeClient: Valkey }> = [];

        for (const pattern of scanPatternsForThread(this.name, threadId, escapeGlobPattern)) {
          await clusterScan(this.client, pattern, async (keys, nodeClient) => {
            for (const key of keys) {
              scannedEntries.push({ key, nodeClient });
            }
          });
        }

        const nestedChildren = nestedLegacyChildSegmentsInBatch(
          scannedEntries.map((entry) => entry.key),
          this.name,
          threadId,
        );
        const byNode = new Map<Valkey, string[]>();
        const seen = new Set<string>();
        for (const { key, nodeClient } of scannedEntries) {
          if (seen.has(key) || !keyBelongsToThread(key, this.name, threadId, nestedChildren)) {
            continue;
          }
          seen.add(key);
          const list = byNode.get(nodeClient);
          if (list) {
            list.push(key);
          } else {
            byNode.set(nodeClient, [key]);
          }
        }

        for (const [nodeClient, ownedKeys] of byNode) {
          const pipeline = nodeClient.pipeline();
          for (const key of ownedKeys) pipeline.expire(key, ttl);
          try {
            await pipeline.exec();
            // Per-command EXPIRE results are intentionally not inspected here —
            // unlike DEL, a key disappearing between SCAN and EXPIRE is harmless
            // (it was already gone). DEL pipelines must inspect results because a
            // failed delete would silently leave a key behind. The _approx suffix
            // on the span attribute documents this over-counting trade-off.
            touchedCount += ownedKeys.length;
          } catch (err) {
            throw new ValkeyCommandError('EXPIRE', err);
          }
        }

        span.setAttribute('cache.touched_count_approx', touchedCount);
        span.end();
      } catch (err) {
        span.recordException(err as Error);
        span.end();
        throw err;
      }
    });
  }
}
