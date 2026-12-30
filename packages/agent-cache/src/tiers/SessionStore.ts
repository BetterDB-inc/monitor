import type { Valkey } from '../types';
import type { Telemetry } from '../telemetry';
import { ValkeyCommandError } from '../errors';
import { escapeGlobPattern } from '../utils';
import { clusterScan } from '../cluster';

const ESCAPED_THREAD_MARKER = '@';

function encodeThreadId(threadId: string): string {
  return threadId.replace(/%/g, '%25').replace(/:/g, '%3A');
}

function threadUsesEscapedSegment(threadId: string): boolean {
  return threadId.includes(':') || threadId.includes('%');
}

function threadIdSegment(threadId: string): string {
  if (!threadUsesEscapedSegment(threadId)) {
    return threadId;
  }
  return `${ESCAPED_THREAD_MARKER}${encodeThreadId(threadId)}`;
}

function legacyThreadPrefix(name: string, threadId: string): string {
  return `${name}:session:${threadId}:`;
}

function sessionPrefixForThread(name: string, threadId: string): string {
  return `${name}:session:${threadIdSegment(threadId)}:`;
}

function isDirectLegacyFieldKey(key: string, name: string, threadId: string): boolean {
  const prefix = `${name}:session:${threadId}:`;
  if (!key.startsWith(prefix)) {
    return false;
  }
  const tail = key.slice(prefix.length);
  if (!tail.includes(':')) {
    return true;
  }
  if (tail.startsWith('checkpoint:')) {
    return true;
  }
  if (tail.startsWith('writes:')) {
    return true;
  }
  if (tail.endsWith('__checkpoint_latest')) {
    return true;
  }
  return false;
}

function keyBelongsToThread(key: string, name: string, threadId: string): boolean {
  const escapedPrefix = sessionPrefixForThread(name, threadId);
  if (key.startsWith(escapedPrefix)) {
    if (threadUsesEscapedSegment(threadId)) {
      return true;
    }
    return isDirectLegacyFieldKey(key, name, threadId);
  }
  if (threadUsesEscapedSegment(threadId) && key.startsWith(legacyThreadPrefix(name, threadId))) {
    return true;
  }
  if (!threadUsesEscapedSegment(threadId) && isDirectLegacyFieldKey(key, name, threadId)) {
    return true;
  }
  return false;
}

function fieldScanPrefixes(name: string, threadId: string, fieldPrefix: string): string[] {
  const prefixes = [`${name}:session:${threadIdSegment(threadId)}:${fieldPrefix}`];
  if (threadUsesEscapedSegment(threadId)) {
    prefixes.push(`${name}:session:${threadId}:${fieldPrefix}`);
  }
  return prefixes;
}

function fieldFromSessionKey(key: string, name: string, threadId: string): string | null {
  const escapedPrefix = sessionPrefixForThread(name, threadId);
  if (key.startsWith(escapedPrefix)) {
    return key.slice(escapedPrefix.length);
  }
  const legacyPrefix = legacyThreadPrefix(name, threadId);
  if (key.startsWith(legacyPrefix)) {
    return key.slice(legacyPrefix.length);
  }
  const plainPrefix = `${name}:session:${threadId}:`;
  if (key.startsWith(plainPrefix) && isDirectLegacyFieldKey(key, name, threadId)) {
    return key.slice(plainPrefix.length);
  }
  return null;
}

function scanPatternsForThread(name: string, threadId: string): string[] {
  const escapedPattern = `${escapeGlobPattern(name)}:session:${escapeGlobPattern(threadIdSegment(threadId))}:*`;
  if (threadUsesEscapedSegment(threadId)) {
    return [
      escapedPattern,
      `${escapeGlobPattern(name)}:session:${escapeGlobPattern(threadId)}:*`,
    ];
  }
  return [escapedPattern];
}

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

        const collectKeys = async (pattern: string) => {
        await clusterScan(this.client, pattern, async (keys, nodeClient) => {
          const ownedKeys = keys.filter((key) => keyBelongsToThread(key, this.name, threadId));
          if (ownedKeys.length === 0) {
            return;
          }
          // Pipeline GET — individual commands avoid CROSSSLOT in cluster mode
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
            const field = fieldFromSessionKey(ownedKeys[i], this.name, threadId);
            if (field === null) continue;
            result[field] = value;
            keysToRefresh.push(ownedKeys[i]);
          }

          // Refresh TTL per batch on this node (sliding window)
          if (ttl !== undefined && keysToRefresh.length > 0) {
            const expPipeline = nodeClient.pipeline();
            for (const key of keysToRefresh) expPipeline.expire(key, ttl);
            try {
              await expPipeline.exec();
            } catch {
              // TTL refresh failure should not break the read
            }
          }
        });
        };

        for (const pattern of scanPatternsForThread(this.name, threadId)) {
          await collectKeys(pattern);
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

    const scanPattern = (segment: string) =>
      `${escapeGlobPattern(this.name)}:session:${escapeGlobPattern(segment)}:${escapeGlobPattern(fieldPrefix)}*`;

    const patterns = threadUsesEscapedSegment(threadId)
      ? [scanPattern(threadIdSegment(threadId)), scanPattern(threadId)]
      : [scanPattern(threadIdSegment(threadId))];

    const collect = async (pattern: string) => {
      await clusterScan(this.client, pattern, async (keys, nodeClient) => {
        const ownedKeys = keys.filter((key) =>
          fieldScanPrefixes(this.name, threadId, fieldPrefix).some((prefix) => key.startsWith(prefix)),
        );
        if (ownedKeys.length === 0) {
          return;
        }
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
          const field = fieldFromSessionKey(ownedKeys[i], this.name, threadId);
          if (field === null || !field.startsWith(fieldPrefix)) continue;
          result[field] = value;
        }
      });
    };

    for (const pattern of patterns) {
      await collect(pattern);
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

        const deleteKeys = async (pattern: string) => {
        await clusterScan(this.client, pattern, async (keys, nodeClient) => {
          const ownedKeys = keys.filter((key) => keyBelongsToThread(key, this.name, threadId));
          if (ownedKeys.length === 0) {
            return;
          }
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
        });
        };

        for (const pattern of scanPatternsForThread(this.name, threadId)) {
          await deleteKeys(pattern);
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

        const touchKeys = async (pattern: string) => {
        await clusterScan(this.client, pattern, async (keys, nodeClient) => {
          const ownedKeys = keys.filter((key) => keyBelongsToThread(key, this.name, threadId));
          if (ownedKeys.length === 0) {
            return;
          }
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
        });
        };

        for (const pattern of scanPatternsForThread(this.name, threadId)) {
          await touchKeys(pattern);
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
