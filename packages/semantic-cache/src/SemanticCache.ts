import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { SpanStatusCode, type Span } from '@opentelemetry/api';
import type {
  SemanticCacheOptions,
  CacheCheckOptions,
  CacheStoreOptions,
  CacheCheckResult,
  CacheConfidence,
  CacheStats,
  IndexInfo,
  InvalidateResult,
  Valkey,
  EmbedFn,
  ModelCost,
  ConfigRefreshOptions,
  EmbedderDescriptor,
  EmbeddingModelChangeAction,
  SemanticCacheLogger,
  EntryAnalyticsOptions,
  EntryAnalyticsResult,
  EntrySummary,
} from './types';
import { TTL_SECONDS_MAX, TTL_SECONDS_MIN } from './constants';
import {
  SemanticCacheUsageError,
  EmbeddingError,
  EmbeddingModelChangedError,
  ValkeyCommandError,
} from './errors';
import { embedderFingerprint, getEmbedderDescriptor } from './embedder-identity';
import { createTelemetry, type Telemetry } from './telemetry';
import {
  isIndexNotFoundError,
  parseDimensionFromInfo,
  parseFtInfoStats,
} from '@betterdb/valkey-search-kit';
import {
  encodeFloat32,
  escapeGlobPattern,
  escapeTag,
  parseFtSearchResponse,
  extractText,
  extractBinaryRefs,
  type ContentBlock,
  type TextBlock,
} from './utils';
import { DEFAULT_COST_TABLE } from './defaultCostTable';
import { clusterScan, isClusterClient } from './cluster';
import { createAnalytics, NOOP_ANALYTICS, type Analytics } from './analytics';
import {
  DiscoveryManager,
  REGISTRY_KEY,
  buildSemanticMetadata,
  readMarker,
  type DiscoveryOptions,
} from './discovery';

const INVALIDATE_BATCH_SIZE = 1000;
const CLUSTER_DELETE_CONCURRENCY = 32;
const CLUSTER_USAGE_CONCURRENCY = 32;
const ENTRY_ANALYTICS_LIMIT = 10000;
const ENTRY_ANALYTICS_TOP_N_MAX = 10000;

/**
 * Touch an existing entry only. A bare HINCRBY/HSET would otherwise recreate a
 * deleted or expired key as a TTL-less, untagged hash — resurrecting an entry
 * the cache no longer owns. Guarded by EXISTS so a hit on a key that vanished
 * after FT.SEARCH is a no-op. Single-key, so it is cluster-safe and keeps the
 * per-key routing in {@link SemanticCache.recordEntryUsageBatch}.
 *
 * `last_accessed_at` only moves forward. Hit writes are fire-and-forget and,
 * on a cluster, sent in chunks, so an older batch can land after a newer hit
 * on the same key; every hit still increments `hit_count`, but an older
 * timestamp never overwrites a newer one.
 *
 * KEYS[1] = entry key. ARGV[1] = last_accessed_at (epoch ms). ARGV[2] = TTL
 * seconds, or '' to leave the existing expiry untouched. Returns 1 if the
 * entry was touched, 0 if it was already gone.
 */
const RECORD_USAGE_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
redis.call('HINCRBY', KEYS[1], 'hit_count', 1)
local prev = tonumber(redis.call('HGET', KEYS[1], 'last_accessed_at')) or 0
if tonumber(ARGV[1]) > prev then
  redis.call('HSET', KEYS[1], 'last_accessed_at', ARGV[1])
end
if ARGV[2] ~= '' then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
return 1`;

/**
 * SHA1 of {@link RECORD_USAGE_LUA}. Hits send `EVALSHA` (40-byte digest, not
 * the script body); a `NOSCRIPT` reply is retried once with `EVAL`, which also
 * loads the script on that node. Same mechanism as iovalkey's `defineCommand`,
 * without adding a method to the caller-supplied client object.
 */
const RECORD_USAGE_SHA = createHash('sha1').update(RECORD_USAGE_LUA).digest('hex');

/**
 * Valkey Search rejects a bare `*` query ("Invalid query string syntax") unless
 * it carries a KNN clause, so "every entry" is expressed as an unbounded range
 * on `inserted_at`. Every writer — `store()`, `storeMultipart()` and the Python
 * SDK — sets `inserted_at`, and it is `NUMERIC SORTABLE` in every schema
 * version, so this matches exactly the entries the index holds.
 */
const ALL_ENTRIES_QUERY = '@inserted_at:[-inf +inf]';
/** Entries returned as a hit at least once. Also the filter for `topEntries`. */
const HIT_AT_LEAST_ONCE_QUERY = '@hit_count:[1 +inf]';

/**
 * Namespace tag for the embedding cache.
 *
 * The embedding cache keys on the text alone, so without this a model change
 * is defeated before it is noticed: embed() returns an old-model vector and
 * the new model is never called. Undescribed embedders share a single 'none'
 * namespace, which is exactly the collision they already have today.
 */
function embedSpaceTag(fingerprint: string | undefined): string {
  if (fingerprint === undefined) {
    return 'none';
  }
  return createHash('sha256').update(fingerprint).digest('hex').slice(0, 8);
}

const PACKAGE_VERSION = (require('../package.json') as { version: string }).version;

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

type PipelineResults = Array<[error: Error | null, result: unknown]> | null;

/**
 * Counts keys whose usage-tracking commands failed. `exec()` resolves even
 * when individual commands error (e.g. WRONGTYPE), reporting them as
 * `[err, result]` tuples; a null result means nothing ran.
 */
function countFailedUsageKeys(
  results: PipelineResults,
  keyCount: number,
  commandsPerKey: number,
): { failed: number; error: unknown } {
  if (results === null) {
    return { failed: keyCount, error: new Error('pipeline returned no results') };
  }
  let failed = 0;
  let error: unknown;
  for (let k = 0; k < keyCount; k++) {
    const keyError = results
      .slice(k * commandsPerKey, (k + 1) * commandsPerKey)
      .find(([err]) => err !== null)?.[0];
    if (keyError) {
      failed++;
      error ??= keyError;
    }
  }
  return { failed, error };
}

function parseHitCostMicros(raw: string | undefined | null): number | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) {
    return null;
  }
  return n;
}

function correlationIdFor(prompt: string): string {
  return createHash('sha256').update(prompt).digest('hex').slice(0, 16);
}

export class SemanticCache {
  private readonly client: Valkey;
  private readonly embedFn: EmbedFn;
  private readonly name: string;
  private readonly indexName: string;
  private readonly entryPrefix: string;
  private readonly statsKey: string;
  private readonly similarityWindowKey: string;
  private readonly missPendingKey: string;
  private readonly configKey: string;
  private defaultThreshold: number;
  private defaultTtl: number | undefined;
  private readonly _initialDefaultTtl: number | undefined;
  private categoryThresholds: Record<string, number>;
  private readonly uncertaintyBand: number;
  private readonly telemetry: Telemetry;
  private readonly costTable: Record<string, ModelCost> | undefined;
  private readonly embeddingCacheEnabled: boolean;
  private readonly embeddingCacheTtl: number;
  private readonly embedKeyPrefix: string;
  private readonly discoveryOptions: DiscoveryOptions;
  private readonly _initialDefaultThreshold: number;
  private readonly _initialCategoryThresholds: Record<string, number>;
  private readonly configRefreshOptions: Required<ConfigRefreshOptions>;
  private readonly embedderDescriptor: EmbedderDescriptor | undefined;
  private readonly embeddingModel: string | undefined;
  private readonly onEmbeddingModelChange: EmbeddingModelChangeAction;
  private readonly logger: SemanticCacheLogger;
  private readonly usageTrackingEnabled: boolean;
  private embeddingModelWarned = false;
  private configRefreshTimer: ReturnType<typeof setInterval> | undefined;
  private discovery: DiscoveryManager | null = null;

  private _initialized = false;
  private _dimension = 0;
  private _hasBinaryRefs = false;
  private _hasUsageFields = false;
  /** In-flight fire-and-forget usage writes; drained by shutdown(). */
  private readonly pendingUsageWrites = new Set<Promise<void>>();
  private _initPromise: Promise<void> | null = null;
  private _initGeneration = 0;

  private readonly analyticsOpts: SemanticCacheOptions['analytics'];
  private readonly usesDefaultCostTable: boolean;
  private analytics: Analytics = NOOP_ANALYTICS;
  private statsTimer: ReturnType<typeof setInterval> | undefined;
  private shutdownCalled = false;
  private analyticsInitiated = false;

  /**
   * Creates a new SemanticCache instance.
   *
   * The caller owns the iovalkey client lifecycle. SemanticCache does not
   * close or disconnect the client when it is done. Call client.quit() or
   * client.disconnect() yourself when the application shuts down.
   *
   * Call initialize() before using check() or store().
   */
  constructor(options: SemanticCacheOptions) {
    this.client = options.client;
    this.embedFn = options.embedFn;
    this.embedderDescriptor = getEmbedderDescriptor(options.embedFn);
    this.embeddingModel =
      this.embedderDescriptor === undefined
        ? undefined
        : embedderFingerprint(this.embedderDescriptor);
    this.onEmbeddingModelChange = options.onEmbeddingModelChange ?? 'throw';
    this.logger = options.logger ?? console;
    const usageEnabled = options.usageTracking?.enabled ?? true;
    if (typeof usageEnabled !== 'boolean') {
      throw new TypeError('usageTracking.enabled must be a boolean');
    }
    this.usageTrackingEnabled = usageEnabled;

    this.name = options.name ?? 'betterdb_scache';
    this.indexName = `${this.name}:idx`;
    this.entryPrefix = `${this.name}:entry:`;
    this.statsKey = `${this.name}:__stats`;
    this.similarityWindowKey = `${this.name}:__similarity_window`;
    this.missPendingKey = `${this.name}:__miss_pending`;
    this.configKey = `${this.name}:__config`;
    this.embedKeyPrefix = `${this.name}:embed:${embedSpaceTag(this.embeddingModel)}:`;
    this.defaultThreshold = options.defaultThreshold ?? 0.1;
    this.defaultTtl = options.defaultTtl;
    this._initialDefaultTtl = options.defaultTtl;
    this.categoryThresholds = options.categoryThresholds ?? {};
    this.uncertaintyBand = options.uncertaintyBand ?? 0.05;

    // Build effective cost table
    const useDefault = options.useDefaultCostTable ?? true;
    if (!useDefault && !options.costTable) {
      this.costTable = undefined;
    } else if (!useDefault) {
      this.costTable = options.costTable;
    } else {
      this.costTable = { ...DEFAULT_COST_TABLE, ...(options.costTable ?? {}) };
    }

    // Embedding cache config
    this.embeddingCacheEnabled = options.embeddingCache?.enabled ?? true;
    this.embeddingCacheTtl = options.embeddingCache?.ttl ?? 86400;

    this.telemetry = createTelemetry({
      prefix: options.telemetry?.metricsPrefix ?? 'semantic_cache',
      tracerName: options.telemetry?.tracerName ?? '@betterdb/semantic-cache',
      registry: options.telemetry?.registry,
    });

    this.analyticsOpts = options.analytics;
    this.usesDefaultCostTable = useDefault;
    this.discoveryOptions = options.discovery ?? {};

    // Capture constructor values as fallback when __config fields are absent
    this._initialDefaultThreshold = this.defaultThreshold;
    this._initialCategoryThresholds = { ...this.categoryThresholds };

    // Refresh options
    const refresh = options.configRefresh ?? {};
    this.configRefreshOptions = {
      enabled: refresh.enabled ?? true,
      intervalMs: Math.max(1000, refresh.intervalMs ?? 30_000),
    };
  }

  // -- Lifecycle --

  async initialize(): Promise<void> {
    if (!this._initPromise) {
      this._initPromise = this._doInitialize().catch((err) => {
        this._initPromise = null;
        throw err;
      });
    }
    return this._initPromise;
  }

  async flush(): Promise<void> {
    // Mark uninitialized immediately so concurrent check()/store() calls get
    // a clear SemanticCacheUsageError instead of cryptic Valkey errors.
    this._initialized = false;
    this._initPromise = null;
    this._initGeneration++;

    // Capture and null the discovery ref synchronously, before any await,
    // so a concurrent _doInitialize() (started after _initGeneration++) can't
    // race in and have its new manager overwritten by this flush.
    const discoveryToStop = this.discovery;
    this.discovery = null;
    if (discoveryToStop) {
      await discoveryToStop.stop({ deleteHeartbeat: true });
    }

    await this.dropIndexAndKeys();
    this.analytics.capture('cache_flush');
  }

  /**
   * Drop the index and every key this cache owns, without touching the
   * initialization lifecycle. flush() layers the lifecycle reset on top;
   * _doInitialize() calls this directly, because bumping the generation from
   * inside an in-flight initialize would abandon that initialize halfway.
   */
  private async dropIndexAndKeys(): Promise<void> {
    // Valkey Search 1.2 does not support the DD (Delete Documents) flag on
    // FT.DROPINDEX. Drop the index first, then clean up keys separately.
    try {
      await this.client.call('FT.DROPINDEX', this.indexName);
    } catch (err: unknown) {
      if (!isIndexNotFoundError(err)) {
        throw new ValkeyCommandError('FT.DROPINDEX', err);
      }
    }

    // Cluster-aware SCAN for entry keys and embed cache keys. The name is
    // glob-escaped so a name like `app?` can't match another cache's keys.
    const safeName = escapeGlobPattern(this.name);
    const patterns = [`${safeName}:entry:*`, `${safeName}:embed:*`];

    for (const pattern of patterns) {
      await clusterScan(this.client, pattern, async (keys, nodeClient) => {
        // A multi-key DEL is rejected with CROSSSLOT even against a single
        // master, because the keys it owns still span thousands of hash slots.
        const pipeline = nodeClient.pipeline();
        for (const key of keys) {
          pipeline.del(key);
        }

        let delResults: Array<[Error | null, unknown]> | null;
        try {
          delResults = (await pipeline.exec()) as Array<[Error | null, unknown]> | null;
        } catch (err) {
          throw new ValkeyCommandError('DEL', err);
        }

        if (delResults === null) {
          throw new ValkeyCommandError('DEL', new Error('pipeline was discarded'));
        }

        for (const [delErr] of delResults) {
          if (delErr !== null) {
            throw new ValkeyCommandError('DEL', delErr);
          }
        }
      });
    }

    await this.client.del(this.statsKey);
    await this.client.del(this.similarityWindowKey);
    await this.client.del(this.missPendingKey);

    // The marker describes vectors that no longer exist, and one of the things
    // it records is the model that produced them. Leaving it behind would make
    // flush() unable to clear an embedding-model mismatch: the next
    // initialize() would read the retired model off the stale marker and throw
    // again, so the recovery the error recommends would destroy the cache and
    // still refuse to start. registerDiscovery() writes a fresh one.
    //
    // A cache that opted out of discovery never wrote one, and its deployment
    // may well deny __betterdb:* outright, so touching the registry there would
    // turn a working flush() into a failure after the keys are already gone.
    if (this.discoveryOptions.enabled === false) {
      return;
    }
    try {
      await this.client.hdel(REGISTRY_KEY, this.name);
    } catch (err: unknown) {
      throw new ValkeyCommandError('HDEL', err);
    }
  }

  /**
   * Shut down the analytics client, cancel the stats timer, and stop the
   * discovery heartbeat. Safe to call multiple times.
   */
  async shutdown(): Promise<void> {
    this.shutdownCalled = true;
    // Let in-flight hit_count / last_accessed_at writes land before the
    // caller quits the client.
    await this._drainUsageWrites();
    if (this.configRefreshTimer) {
      clearInterval(this.configRefreshTimer);
      this.configRefreshTimer = undefined;
    }
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = undefined;
    }
    await this.analytics.shutdown();
    await this.dispose();
  }

  /**
   * Graceful shutdown of the discovery layer — stops the heartbeat and
   * deletes this instance's heartbeat key so Monitor marks the cache offline
   * immediately. Does NOT touch the registry hash, the FT index, or any
   * entries. Safe to call multiple times.
   */
  async dispose(): Promise<void> {
    if (this.configRefreshTimer) {
      clearInterval(this.configRefreshTimer);
      this.configRefreshTimer = undefined;
    }
    if (this._initPromise) {
      await this._initPromise.catch(() => {});
    }
    if (this.discovery) {
      await this.discovery.stop({ deleteHeartbeat: true });
      this.discovery = null;
    }
  }

  // -- Public operations --

  async check(
    prompt: string | ContentBlock[],
    options?: CacheCheckOptions,
  ): Promise<CacheCheckResult> {
    this.assertInitialized('check');
    this.analytics.onActivity();

    return this.traced('check', async (span) => {
      const category = options?.category ?? '';
      const threshold =
        options?.threshold ??
        (category && this.categoryThresholds[category] !== undefined
          ? this.categoryThresholds[category]
          : this.defaultThreshold);

      // Resolve text and binary refs from prompt
      const { text: promptText, binaryRefs } = await this.resolvePrompt(prompt);

      // Stale model detection
      const checkStale = (options?.staleAfterModelChange ?? false) && !!options?.currentModel;

      // Rerank option
      const rerankOpts = options?.rerank;
      const k = rerankOpts ? rerankOpts.k : (options?.k ?? 1);

      const { vector: embedding, durationSec: embedSec } = await this.embed(promptText);
      this.assertDimension(embedding);

      // Build filter
      const userFilter = options?.filter;
      // AND semantics: each ref must be present — chain separate TAG clauses.
      const binaryFilter =
        binaryRefs.length > 0 && this._hasBinaryRefs
          ? binaryRefs.length === 1
            ? `@binary_refs:{${escapeTag(binaryRefs[0])}}`
            : binaryRefs.map((r) => `@binary_refs:{${escapeTag(r)}}`).join(' ')
          : null;
      const combinedFilter = [userFilter, binaryFilter].filter(Boolean).join(' ');
      const filterExpr = combinedFilter ? `(${combinedFilter})` : '*';

      const query = `${filterExpr}=>[KNN ${k} @embedding $vec AS __score]`;
      const searchStart = performance.now();
      let rawResult: unknown;
      try {
        rawResult = await this.client.call(
          'FT.SEARCH',
          this.indexName,
          query,
          'PARAMS',
          '2',
          'vec',
          encodeFloat32(embedding),
          'LIMIT',
          '0',
          String(k),
          'DIALECT',
          '2',
        );
      } catch (err) {
        throw new ValkeyCommandError('FT.SEARCH', err);
      }
      const searchMs = performance.now() - searchStart;

      const parsed = parseFtSearchResponse(rawResult);
      const categoryLabel = category || 'none';
      const timingAttrs = { embedding_latency_ms: embedSec * 1000, search_latency_ms: searchMs };

      // No candidates at all
      if (parsed.length === 0) {
        await this.recordStat('misses');
        this.telemetry.metrics.requestsTotal
          .labels({ cache_name: this.name, result: 'miss', category: categoryLabel })
          .inc();
        span.setAttributes({
          'cache.hit': false,
          'cache.name': this.name,
          'cache.category': categoryLabel,
          ...timingAttrs,
        });
        return { hit: false, confidence: 'miss' as const };
      }

      const scoreStr = parsed[0].fields['__score'];
      const score = scoreStr !== undefined ? parseFloat(scoreStr) : NaN;

      if (!isNaN(score)) {
        this.telemetry.metrics.similarityScore
          .labels({ cache_name: this.name, category: categoryLabel })
          .observe(score);
      }

      // Miss (no usable score, or score exceeds threshold)
      if (isNaN(score) || score > threshold) {
        if (!isNaN(score)) {
          const missMember = await this.recordSimilarityWindow(score, 'miss', category, null);
          await this.recordMissPending(promptText, missMember);
        }
        await this.recordStat('misses');
        this.telemetry.metrics.requestsTotal
          .labels({ cache_name: this.name, result: 'miss', category: categoryLabel })
          .inc();
        span.setAttributes({
          'cache.hit': false,
          'cache.name': this.name,
          'cache.category': categoryLabel,
          ...timingAttrs,
          ...(isNaN(score) ? {} : { 'cache.similarity': score, 'cache.threshold': threshold }),
        });

        const result: CacheCheckResult = { hit: false, confidence: 'miss' as const };
        if (!isNaN(score)) {
          result.similarity = score;
          result.nearestMiss = { similarity: score, deltaToThreshold: score - threshold };
        }
        return result;
      }

      // Rerank: apply rerankFn to all candidates above threshold
      let winnerParsedIndex = 0;
      if (rerankOpts && parsed.length > 0) {
        // Preserve the original parsed[] index alongside each candidate so we
        // can map back even when NaN-scored entries are filtered out.
        const indexedCandidates = parsed
          .map((r, i) => ({ i, s: parseFloat(r.fields['__score'] ?? 'NaN') }))
          .filter(({ s }) => !isNaN(s))
          .map(({ i, s }) => ({
            origIdx: i,
            candidate: {
              response: parsed[i].fields['response'] ?? '',
              similarity: s,
              prompt: parsed[i].fields['prompt'] ?? '',
            },
          }));
        const picked = await rerankOpts.rerankFn(
          promptText,
          indexedCandidates.map((x) => x.candidate),
        );
        // Explicit bounds check: -1 means "reject all"; out-of-range is a caller bug
        // treated as a miss rather than silently falling back to the top candidate.
        if (picked === -1 || picked < 0 || picked >= indexedCandidates.length) {
          const missMember = await this.recordSimilarityWindow(score, 'miss', category, null);
          await this.recordMissPending(promptText, missMember);
          await this.recordStat('misses');
          this.telemetry.metrics.requestsTotal
            .labels({ cache_name: this.name, result: 'miss', category: categoryLabel })
            .inc();
          span.setAttributes({
            'cache.hit': false,
            'cache.name': this.name,
            'cache.reranked': true,
          });
          return { hit: false, confidence: 'miss' as const };
        }
        // Map back to the original parsed[] index (not the candidates[] index)
        winnerParsedIndex = indexedCandidates[picked].origIdx;
      }

      const winner = parsed[winnerParsedIndex] ?? parsed[0];
      const winnerScore = parseFloat(winner.fields['__score'] ?? String(score));

      // Stale model check: if winner's model differs from currentModel, evict and treat as miss
      if (checkStale) {
        const storedModel = winner.fields['model'] ?? '';
        if (storedModel && storedModel !== options!.currentModel) {
          // Evict stale entry
          try {
            await this.client.del(winner.key);
          } catch {
            /* best effort */
          }
          const missMember = await this.recordSimilarityWindow(winnerScore, 'miss', category, null);
          await this.recordMissPending(promptText, missMember);
          this.telemetry.metrics.staleModelEvictions.labels({ cache_name: this.name }).inc();
          await this.recordStat('misses');
          this.telemetry.metrics.requestsTotal
            .labels({ cache_name: this.name, result: 'miss', category: categoryLabel })
            .inc();
          span.setAttributes({ 'cache.hit': false, 'cache.stale_evicted': true });
          return { hit: false, confidence: 'miss' as const };
        }
      }

      // All checks passed — compute confidence (recordSimilarityWindow moves to after judge)
      let confidence: CacheConfidence =
        winnerScore >= threshold - this.uncertaintyBand ? 'uncertain' : 'high';

      const matchedKey = winner.key;

      // --- LLM-as-judge for borderline hits ---
      if (options?.judge && confidence === 'uncertain') {
        const judgeStart = performance.now();
        const timeoutMs = options.judge.timeoutMs ?? 2000;
        const onError = options.judge.onError ?? 'accept';

        type JudgeDecision =
          | 'accept'
          | 'reject'
          | 'error_accept'
          | 'error_reject'
          | 'timeout_accept'
          | 'timeout_reject';
        let decision: JudgeDecision;

        const judgeController = new AbortController();
        try {
          const accepted = await raceWithTimeout(
            options.judge.judgeFn({
              prompt: promptText,
              response: winner.fields['response'] ?? '',
              similarity: winnerScore,
              threshold,
              category: category || undefined,
              // Reserved for consumer judge functions; not consumed by the built-in judge path.
              cachedPrompt: winner.fields['prompt'] ?? '',
              signal: judgeController.signal,
            }),
            timeoutMs,
            () => judgeController.abort(),
          );
          decision = accepted ? 'accept' : 'reject';
        } catch (err) {
          // raceWithTimeout already aborted the controller on the timeout path.
          const isTimeout = err instanceof JudgeTimeoutError;
          if (onError === 'accept') {
            decision = isTimeout ? 'timeout_accept' : 'error_accept';
          } else {
            decision = isTimeout ? 'timeout_reject' : 'error_reject';
          }
        }

        const judgeSec = (performance.now() - judgeStart) / 1000;
        this.telemetry.metrics.judgeDecisions
          .labels({ cache_name: this.name, category: categoryLabel, decision })
          .inc();
        this.telemetry.metrics.judgeDuration
          .labels({ cache_name: this.name, category: categoryLabel, decision })
          .observe(judgeSec);

        span.setAttributes({
          'cache.judge.invoked': true,
          'cache.judge.decision': decision,
          'cache.judge.latency_ms': judgeSec * 1000,
        });

        if (decision === 'accept') {
          confidence = 'high';
          // Fall through to hit-return path
        } else if (decision === 'error_accept' || decision === 'timeout_accept') {
          // Preserve 'uncertain'; fall through to hit-return path
        } else {
          // reject / error_reject / timeout_reject → treat as miss
          const missMember = await this.recordSimilarityWindow(winnerScore, 'miss', category, null);
          await this.recordMissPending(promptText, missMember);
          await this.recordStat('misses');
          this.telemetry.metrics.requestsTotal
            .labels({ cache_name: this.name, result: 'miss', category: categoryLabel })
            .inc();
          span.setAttributes({
            'cache.hit': false,
            'cache.name': this.name,
            'cache.category': categoryLabel,
          });
          return {
            hit: false,
            confidence: 'miss' as const,
            similarity: winnerScore,
            nearestMiss: {
              similarity: winnerScore,
              threshold,
              deltaToThreshold: winnerScore - threshold,
              matchedKey,
            },
          };
        }
      }
      // --- End judge ---

      const hitCostMicros = parseHitCostMicros(winner.fields['cost_micros']);

      // Record as genuine hit (moved here from before the judge block)
      await this.recordSimilarityWindow(winnerScore, 'hit', category, hitCostMicros);
      await this.recordStat('hits');
      const metricResult = confidence === 'uncertain' ? 'uncertain_hit' : 'hit';
      this.telemetry.metrics.requestsTotal
        .labels({ cache_name: this.name, result: metricResult, category: categoryLabel })
        .inc();

      if (matchedKey) {
        await this.recordEntryUsage(matchedKey);
      }

      // Cost saved
      let costSaved: number | undefined;
      if (hitCostMicros !== null) {
        costSaved = hitCostMicros / 1_000_000;
        // Atomically increment cost_saved_micros in stats
        await this.client.hincrby(this.statsKey, 'cost_saved_micros', hitCostMicros);
        this.telemetry.metrics.costSavedTotal
          .labels({ cache_name: this.name, category: categoryLabel })
          .inc(costSaved);
      }

      // Content blocks
      let contentBlocks: import('./utils').ContentBlock[] | undefined;
      const contentBlocksStr = winner.fields['content_blocks'];
      if (contentBlocksStr) {
        try {
          contentBlocks = JSON.parse(contentBlocksStr);
        } catch {
          /* ignore parse errors */
        }
      }

      span.setAttributes({
        'cache.hit': true,
        'cache.similarity': winnerScore,
        'cache.threshold': threshold,
        'cache.confidence': confidence,
        'cache.matched_key': matchedKey,
        'cache.category': categoryLabel,
        ...timingAttrs,
      });

      const result: CacheCheckResult = {
        hit: true,
        response: winner.fields['response'],
        similarity: winnerScore,
        confidence,
        matchedKey,
      };
      if (costSaved !== undefined) result.costSaved = costSaved;
      if (contentBlocks) result.contentBlocks = contentBlocks;
      return result;
    });
  }

  async store(
    prompt: string | ContentBlock[],
    response: string,
    options?: CacheStoreOptions,
  ): Promise<string> {
    this.assertInitialized('store');
    this.analytics.onActivity();

    return this.traced('store', async (span) => {
      const { text: promptText, binaryRefs } = await this.resolvePrompt(prompt);
      const { vector: embedding, durationSec: embedSec } = await this.embed(promptText);
      this.assertDimension(embedding);

      const entryKey = `${this.entryPrefix}${randomUUID()}`;
      const category = options?.category ?? '';
      const model = options?.model ?? '';

      // Compute cost if tokens and model provided
      let costMicros: number | undefined;
      if (
        options?.model &&
        options?.inputTokens !== undefined &&
        options?.outputTokens !== undefined &&
        this.costTable
      ) {
        const pricing = this.costTable[options.model];
        if (pricing) {
          costMicros = Math.round(
            ((options.inputTokens * pricing.inputPer1k) / 1000 +
              (options.outputTokens * pricing.outputPer1k) / 1000) *
              1_000_000,
          );
        }
      }

      const hashFields: Record<string, string | Buffer> = {
        prompt: promptText,
        response,
        model,
        category,
        inserted_at: Date.now().toString(),
        hit_count: '0',
        last_accessed_at: '0',
        metadata: JSON.stringify(options?.metadata ?? {}),
        embedding: encodeFloat32(embedding),
      };

      if (binaryRefs.length > 0) {
        hashFields['binary_refs'] = binaryRefs.join(',');
      }

      if (costMicros !== undefined && costMicros > 0) {
        hashFields['cost_micros'] = String(costMicros);
      }

      if (options?.temperature !== undefined) {
        hashFields['temperature'] = String(options.temperature);
      }
      if (options?.topP !== undefined) {
        hashFields['top_p'] = String(options.topP);
      }
      if (options?.seed !== undefined) {
        hashFields['seed'] = String(options.seed);
      }

      try {
        await this.client.hset(entryKey, hashFields);
      } catch (err) {
        throw new ValkeyCommandError('HSET', err);
      }

      const ttl = options?.ttl ?? this.defaultTtl;
      if (ttl !== undefined) await this.client.expire(entryKey, ttl);

      span.setAttributes({
        'cache.name': this.name,
        'cache.key': entryKey,
        'cache.ttl': ttl ?? -1,
        'cache.category': category || 'none',
        'cache.model': model || 'none',
        embedding_latency_ms: embedSec * 1000,
      });

      if (costMicros !== undefined && costMicros >= 0) {
        await this.applyCostToPendingMiss(promptText, costMicros);
      }

      return entryKey;
    });
  }

  /**
   * Store structured content blocks as the cached response.
   * Populates both the response field (from TextBlock text) and content_blocks (full JSON).
   */
  async storeMultipart(
    prompt: string | ContentBlock[],
    blocks: ContentBlock[],
    options?: CacheStoreOptions,
  ): Promise<string> {
    this.assertInitialized('storeMultipart');

    return this.traced('storeMultipart', async (span) => {
      const { text: promptText, binaryRefs } = await this.resolvePrompt(prompt);
      const { vector: embedding, durationSec: embedSec } = await this.embed(promptText);
      this.assertDimension(embedding);

      // Derive text response from blocks for backward compat
      const textResponse = extractText(blocks);

      const entryKey = `${this.entryPrefix}${randomUUID()}`;
      const category = options?.category ?? '';
      const model = options?.model ?? '';

      let costMicros: number | undefined;
      if (
        options?.model &&
        options?.inputTokens !== undefined &&
        options?.outputTokens !== undefined &&
        this.costTable
      ) {
        const pricing = this.costTable[options.model];
        if (pricing) {
          costMicros = Math.round(
            ((options.inputTokens * pricing.inputPer1k) / 1000 +
              (options.outputTokens * pricing.outputPer1k) / 1000) *
              1_000_000,
          );
        }
      }

      const hashFields: Record<string, string | Buffer> = {
        prompt: promptText,
        response: textResponse,
        model,
        category,
        inserted_at: Date.now().toString(),
        hit_count: '0',
        last_accessed_at: '0',
        metadata: JSON.stringify(options?.metadata ?? {}),
        embedding: encodeFloat32(embedding),
        content_blocks: JSON.stringify(blocks),
      };

      if (binaryRefs.length > 0) {
        hashFields['binary_refs'] = binaryRefs.join(',');
      }
      if (costMicros !== undefined && costMicros > 0) {
        hashFields['cost_micros'] = String(costMicros);
      }
      if (options?.temperature !== undefined) {
        hashFields['temperature'] = String(options.temperature);
      }
      if (options?.topP !== undefined) hashFields['top_p'] = String(options.topP);
      if (options?.seed !== undefined) hashFields['seed'] = String(options.seed);

      try {
        await this.client.hset(entryKey, hashFields);
      } catch (err) {
        throw new ValkeyCommandError('HSET', err);
      }

      const ttl = options?.ttl ?? this.defaultTtl;
      if (ttl !== undefined) await this.client.expire(entryKey, ttl);

      span.setAttributes({
        'cache.name': this.name,
        'cache.key': entryKey,
        'cache.ttl': ttl ?? -1,
        'cache.category': category || 'none',
        'cache.model': model || 'none',
        embedding_latency_ms: embedSec * 1000,
      });

      if (costMicros !== undefined && costMicros >= 0) {
        await this.applyCostToPendingMiss(promptText, costMicros);
      }

      return entryKey;
    });
  }

  /**
   * Check multiple prompts in parallel, using pipelined FT.SEARCH calls.
   * Returns results in input order.
   */
  async checkBatch(
    prompts: (string | ContentBlock[])[],
    options?: CacheCheckOptions,
  ): Promise<CacheCheckResult[]> {
    this.assertInitialized('checkBatch');

    if (prompts.length === 0) return [];

    if (options?.rerank) {
      throw new SemanticCacheUsageError(
        "checkBatch() does not support the 'rerank' option. Use check() for reranking individual prompts.",
      );
    }
    if (options?.staleAfterModelChange) {
      throw new SemanticCacheUsageError(
        "checkBatch() does not support 'staleAfterModelChange'. Use check() for stale-model eviction.",
      );
    }
    if (options?.judge) {
      throw new SemanticCacheUsageError(
        "checkBatch() does not support the 'judge' option. Use check() for LLM-as-judge adjudication.",
      );
    }

    return this.traced('checkBatch', async (span) => {
      // Resolve all prompts and embed in parallel
      const resolved = await Promise.all(prompts.map((p) => this.resolvePrompt(p)));
      const embeddings = await Promise.all(resolved.map(({ text }) => this.embed(text)));

      const category = options?.category ?? '';
      const threshold =
        options?.threshold ??
        (category && this.categoryThresholds[category] !== undefined
          ? this.categoryThresholds[category]
          : this.defaultThreshold);
      const k = options?.k ?? 1;
      const userFilter = options?.filter;

      // Pipeline all FT.SEARCH calls
      const pipeline = this.client.pipeline();
      for (let i = 0; i < prompts.length; i++) {
        const { binaryRefs } = resolved[i];
        const { vector: embedding } = embeddings[i];

        const binaryFilter =
          binaryRefs.length > 0 && this._hasBinaryRefs
            ? binaryRefs.length === 1
              ? `@binary_refs:{${escapeTag(binaryRefs[0])}}`
              : binaryRefs.map((r) => `@binary_refs:{${escapeTag(r)}}`).join(' ')
            : null;
        const combinedFilter = [userFilter, binaryFilter].filter(Boolean).join(' ');
        const filterExpr = combinedFilter ? `(${combinedFilter})` : '*';
        const query = `${filterExpr}=>[KNN ${k} @embedding $vec AS __score]`;

        pipeline.call(
          'FT.SEARCH',
          this.indexName,
          query,
          'PARAMS',
          '2',
          'vec',
          encodeFloat32(embedding),
          'LIMIT',
          '0',
          String(k),
          'DIALECT',
          '2',
        );
      }

      const pipelineResults = await pipeline.exec();
      span.setAttributes({ 'cache.batch_size': prompts.length, 'cache.name': this.name });

      const results: CacheCheckResult[] = [];
      const categoryLabel = category || 'none';
      const hitKeys: string[] = [];

      for (let i = 0; i < prompts.length; i++) {
        const pipelineEntry = pipelineResults?.[i];
        const err = pipelineEntry?.[0];
        const rawResult = pipelineEntry?.[1];

        if (err) {
          await this.recordStat('misses');
          this.telemetry.metrics.requestsTotal
            .labels({ cache_name: this.name, result: 'miss', category: categoryLabel })
            .inc();
          results.push({ hit: false, confidence: 'miss' as const });
          continue;
        }

        const parsed = parseFtSearchResponse(rawResult);

        if (parsed.length === 0) {
          await this.recordStat('misses');
          this.telemetry.metrics.requestsTotal
            .labels({ cache_name: this.name, result: 'miss', category: categoryLabel })
            .inc();
          results.push({ hit: false, confidence: 'miss' as const });
          continue;
        }

        const scoreStr = parsed[0].fields['__score'];
        const score = scoreStr !== undefined ? parseFloat(scoreStr) : NaN;

        if (isNaN(score) || score > threshold) {
          if (!isNaN(score)) {
            const missMember = await this.recordSimilarityWindow(score, 'miss', category, null);
            await this.recordMissPending(resolved[i].text, missMember);
          }
          await this.recordStat('misses');
          this.telemetry.metrics.requestsTotal
            .labels({ cache_name: this.name, result: 'miss', category: categoryLabel })
            .inc();
          const result: CacheCheckResult = { hit: false, confidence: 'miss' as const };
          if (!isNaN(score)) {
            result.similarity = score;
            result.nearestMiss = { similarity: score, deltaToThreshold: score - threshold };
          }
          results.push(result);
          continue;
        }

        const hitCostMicros = parseHitCostMicros(parsed[0].fields['cost_micros']);
        await this.recordSimilarityWindow(score, 'hit', category, hitCostMicros);
        const confidence: CacheConfidence =
          score >= threshold - this.uncertaintyBand ? 'uncertain' : 'high';
        await this.recordStat('hits');
        const metricResult = confidence === 'uncertain' ? 'uncertain_hit' : 'hit';
        this.telemetry.metrics.requestsTotal
          .labels({ cache_name: this.name, result: metricResult, category: categoryLabel })
          .inc();

        const matchedKey = parsed[0].key;
        if (matchedKey) {
          hitKeys.push(matchedKey);
        }

        let costSaved: number | undefined;
        if (hitCostMicros !== null) {
          costSaved = hitCostMicros / 1_000_000;
          await this.client.hincrby(this.statsKey, 'cost_saved_micros', hitCostMicros);
          this.telemetry.metrics.costSavedTotal
            .labels({ cache_name: this.name, category: categoryLabel })
            .inc(costSaved);
        }

        let contentBlocks: import('./utils').ContentBlock[] | undefined;
        const contentBlocksStr = parsed[0].fields['content_blocks'];
        if (contentBlocksStr) {
          try {
            contentBlocks = JSON.parse(contentBlocksStr);
          } catch {
            /* ignore */
          }
        }

        const result: CacheCheckResult = {
          hit: true,
          response: parsed[0].fields['response'],
          similarity: score,
          confidence,
          matchedKey,
        };
        if (costSaved !== undefined) result.costSaved = costSaved;
        if (contentBlocks) result.contentBlocks = contentBlocks;
        results.push(result);
      }

      await this.recordEntryUsageBatch(hitKeys);

      return results;
    });
  }

  /**
   * Deletes keys that may live on different shards.
   *
   * FT.SEARCH results fan out across the whole keyspace, so neither a multi-key
   * DEL nor a pipeline can carry them on a cluster — iovalkey requires every key
   * in a cluster pipeline to share one hash slot. Single-key deletes are routed
   * individually; standalone keeps the one-command path.
   */
  private async deleteKeys(keys: string[]): Promise<void> {
    if (!isClusterClient(this.client)) {
      try {
        await this.client.del(keys);
      } catch (err) {
        throw new ValkeyCommandError('DEL', err);
      }
      return;
    }

    for (let i = 0; i < keys.length; i += CLUSTER_DELETE_CONCURRENCY) {
      const chunk = keys.slice(i, i + CLUSTER_DELETE_CONCURRENCY);
      const settled = await Promise.allSettled(
        chunk.map((key) => {
          return this.client.del(key);
        }),
      );

      for (const result of settled) {
        if (result.status === 'rejected') {
          throw new ValkeyCommandError('DEL', result.reason);
        }
      }
    }
  }

  /**
   * Deletes all entries matching a valkey-search filter expression.
   *
   * **Security note:** `filter` is passed directly to FT.SEARCH. Only pass
   * trusted, programmatically-constructed expressions - never unsanitised
   * user input.
   */
  async invalidate(filter: string): Promise<InvalidateResult> {
    this.assertInitialized('invalidate');

    return this.traced('invalidate', async (span) => {
      let rawResult: unknown;
      try {
        rawResult = await this.client.call(
          'FT.SEARCH',
          this.indexName,
          filter,
          'RETURN',
          '0',
          'LIMIT',
          '0',
          String(INVALIDATE_BATCH_SIZE),
          'DIALECT',
          '2',
        );
      } catch (err) {
        throw new ValkeyCommandError('FT.SEARCH', err);
      }

      const parsed = parseFtSearchResponse(rawResult);
      if (parsed.length === 0) {
        span.setAttributes({
          'cache.name': this.name,
          'cache.filter': filter,
          'cache.deleted_count': 0,
          'cache.truncated': false,
        });
        return { deleted: 0, truncated: false };
      }

      const keys = parsed.map((r) => r.key);
      const truncated = keys.length === INVALIDATE_BATCH_SIZE;
      await this.deleteKeys(keys);

      span.setAttributes({
        'cache.name': this.name,
        'cache.filter': filter,
        'cache.deleted_count': keys.length,
        'cache.truncated': truncated,
      });
      return { deleted: keys.length, truncated };
    });
  }

  /** Delete all entries tagged with the given model name. */
  async invalidateByModel(model: string): Promise<number> {
    let total = 0;
    let result: InvalidateResult;
    do {
      result = await this.invalidate(`@model:{${escapeTag(model)}}`);
      total += result.deleted;
    } while (result.truncated);
    return total;
  }

  /** Delete all entries tagged with the given category. */
  async invalidateByCategory(category: string): Promise<number> {
    let total = 0;
    let result: InvalidateResult;
    do {
      result = await this.invalidate(`@category:{${escapeTag(category)}}`);
      total += result.deleted;
    } while (result.truncated);
    return total;
  }

  async stats(): Promise<CacheStats> {
    this.assertInitialized('stats');
    const raw = await this.client.hgetall(this.statsKey);
    const hits = parseInt(raw?.hits ?? '0', 10);
    const misses = parseInt(raw?.misses ?? '0', 10);
    const total = parseInt(raw?.total ?? '0', 10);
    const costSavedMicros = parseInt(raw?.cost_saved_micros ?? '0', 10);
    return { hits, misses, total, hitRate: total === 0 ? 0 : hits / total, costSavedMicros };
  }

  async indexInfo(): Promise<IndexInfo> {
    this.assertInitialized('indexInfo');
    let raw: unknown;
    try {
      raw = await this.client.call('FT.INFO', this.indexName);
    } catch (err) {
      throw new ValkeyCommandError('FT.INFO', err);
    }

    const { numDocs, indexingState } = parseFtInfoStats(raw as unknown[]);

    return { name: this.indexName, numDocs, dimension: this._dimension, indexingState };
  }

  /**
   * Analyze the rolling similarity score window and recommend threshold adjustments.
   */
  async thresholdEffectiveness(options?: {
    category?: string;
    minSamples?: number;
  }): Promise<ThresholdEffectivenessResult> {
    this.assertInitialized('thresholdEffectiveness');

    const minSamples = options?.minSamples ?? 100;
    const category = options?.category;
    const threshold =
      category && this.categoryThresholds[category] !== undefined
        ? this.categoryThresholds[category]
        : this.defaultThreshold;

    // Read all window entries
    let rawEntries: string[];
    try {
      rawEntries = (await this.client.zrange(this.similarityWindowKey, '0', '-1')) as string[];
    } catch {
      rawEntries = [];
    }

    // Parse and optionally filter by category
    const entries: Array<{ score: number; result: 'hit' | 'miss'; category: string }> = [];
    for (const raw of rawEntries) {
      try {
        const entry = JSON.parse(String(raw));
        if (
          typeof entry.score === 'number' &&
          (entry.result === 'hit' || entry.result === 'miss')
        ) {
          if (!category || entry.category === category) {
            entries.push(entry);
          }
        }
      } catch {
        /* skip corrupt entries */
      }
    }

    const sampleCount = entries.length;
    const categoryLabel = category ?? 'all';

    if (sampleCount < minSamples) {
      return {
        category: categoryLabel,
        sampleCount,
        currentThreshold: threshold,
        hitRate: 0,
        uncertainHitRate: 0,
        nearMissRate: 0,
        avgHitSimilarity: 0,
        avgMissSimilarity: 0,
        recommendation: 'insufficient_data',
        reasoning: `Only ${sampleCount} samples collected; ${minSamples} required for a reliable recommendation.`,
      };
    }

    const hits = entries.filter((e) => e.result === 'hit');
    const misses = entries.filter((e) => e.result === 'miss');

    const hitRate = hits.length / sampleCount;
    const uncertainHits = hits.filter((e) => e.score >= threshold - this.uncertaintyBand);
    const uncertainHitRate = hits.length > 0 ? uncertainHits.length / hits.length : 0;

    // Near-misses are scores just ABOVE the threshold (genuine close misses).
    // Scores below the threshold recorded as misses (rerank rejection, stale eviction)
    // must be excluded — they produce negative avgNearMissDelta, causing
    // recommendedThreshold = threshold + negative < threshold, contradicting "loosen".
    const nearMisses = misses.filter((e) => e.score > threshold && e.score <= threshold + 0.03);
    const nearMissRate = misses.length > 0 ? nearMisses.length / misses.length : 0;

    const avgHitSimilarity =
      hits.length > 0 ? hits.reduce((s, e) => s + e.score, 0) / hits.length : 0;
    const avgMissSimilarity =
      misses.length > 0 ? misses.reduce((s, e) => s + e.score, 0) / misses.length : 0;

    // avgNearMissDelta: how far above the threshold near-misses are on average
    const avgNearMissDelta =
      nearMisses.length > 0
        ? nearMisses.reduce((s, e) => s + (e.score - threshold), 0) / nearMisses.length
        : 0;

    let recommendation: ThresholdEffectivenessResult['recommendation'];
    let recommendedThreshold: number | undefined;
    let reasoning: string;

    if (uncertainHitRate > 0.2) {
      recommendation = 'tighten_threshold';
      recommendedThreshold = Math.max(0, threshold - this.uncertaintyBand * 1.5);
      reasoning = `${(uncertainHitRate * 100).toFixed(1)}% of hits are in the uncertainty band - tighten the threshold to reduce false positives.`;
    } else if (nearMissRate > 0.3 && avgNearMissDelta < 0.03) {
      recommendation = 'loosen_threshold';
      recommendedThreshold = threshold + avgNearMissDelta;
      reasoning = `${(nearMissRate * 100).toFixed(1)}% of misses are very close to the threshold - consider loosening to capture more hits.`;
    } else {
      recommendation = 'optimal';
      reasoning = `Hit rate is ${(hitRate * 100).toFixed(1)}% with ${(uncertainHitRate * 100).toFixed(1)}% uncertain hits - threshold appears well-calibrated.`;
    }

    return {
      category: categoryLabel,
      sampleCount,
      currentThreshold: threshold,
      hitRate,
      uncertainHitRate,
      nearMissRate,
      avgHitSimilarity,
      avgMissSimilarity,
      recommendation,
      recommendedThreshold,
      reasoning,
    };
  }

  /**
   * Returns threshold effectiveness results for every category seen in the
   * rolling window, plus one aggregate result for all categories combined.
   */
  async thresholdEffectivenessAll(options?: {
    minSamples?: number;
  }): Promise<ThresholdEffectivenessResult[]> {
    this.assertInitialized('thresholdEffectivenessAll');

    let rawEntries: string[];
    try {
      rawEntries = (await this.client.zrange(this.similarityWindowKey, '0', '-1')) as string[];
    } catch {
      rawEntries = [];
    }

    // Collect unique categories
    const categories = new Set<string>();
    for (const raw of rawEntries) {
      try {
        const entry = JSON.parse(raw);
        if (entry.category) categories.add(entry.category);
      } catch {
        /* skip */
      }
    }

    const results = await Promise.all([
      this.thresholdEffectiveness({ minSamples: options?.minSamples }),
      ...[...categories]
        .filter(Boolean)
        .map((cat) =>
          this.thresholdEffectiveness({ category: cat, minSamples: options?.minSamples }),
        ),
    ]);

    return results;
  }

  /**
   * Per-entry usage analytics: how many entries have ever been hit, which are
   * hottest, and how many are cold (never hit, or not accessed recently).
   *
   * When the FT index includes the hit_count / last_accessed_at sortable
   * fields (created at or after the version that introduced them), counts use
   * server-side FT.SEARCH with LIMIT 0 0 (no materialization); top entries use
   * SORTBY hit_count DESC with LIMIT 0 topN. For an older index it falls back
   * to a SCAN + pipelined HMGET of 5 fields (sampled, max 10,000) — correct but
   * slower. Rebuild the index non-destructively to enable the fast path (see
   * "Upgrading an index created before 0.15.0" in the README).
   *
   * On a legacy index, stats reflect a sample of up to 10,000 entries in
   * implementation-defined scan order — totalEntries is the sample size, not
   * the absolute entry count. The same non-destructive rebuild gives exact
   * server-side counts.
   *
   * `topN` must be an integer in [0, 10000] (0 skips the SORTBY query and
   * returns an empty `topEntries`); `coldAfterDays` must be a non-negative
   * finite number. Anything else throws a `RangeError`.
   */
  async entryAnalytics(options?: EntryAnalyticsOptions): Promise<EntryAnalyticsResult> {
    this.assertInitialized('entryAnalytics');
    const topN = options?.topN ?? 10;
    const coldAfterDays = options?.coldAfterDays ?? 7;
    if (!Number.isInteger(topN) || topN < 0 || topN > ENTRY_ANALYTICS_TOP_N_MAX) {
      throw new RangeError(
        `entryAnalytics: topN must be an integer in [0, ${ENTRY_ANALYTICS_TOP_N_MAX}], got ${topN}`,
      );
    }
    if (!Number.isFinite(coldAfterDays) || coldAfterDays < 0) {
      throw new RangeError(
        `entryAnalytics: coldAfterDays must be a non-negative number, got ${coldAfterDays}`,
      );
    }
    return this.traced('entryAnalytics', async (span) => {
      const coldCutoff = Date.now() - coldAfterDays * 24 * 60 * 60 * 1000;

      let totalEntries: number;
      let neverHitCount: number;
      let coldEntryCount: number;
      let topEntries: EntrySummary[];
      let sampled = false;

      if (this._hasUsageFields) {
        try {
          ({ totalEntries, neverHitCount, coldEntryCount, topEntries } =
            await this.collectAnalyticsViaSearch(coldCutoff, topN));
        } catch (err) {
          try {
            this.logger.warn(
              `@betterdb/semantic-cache '${this.name}': entryAnalytics FT.SEARCH failed, ` +
                `falling back to sampled SCAN (up to ${ENTRY_ANALYTICS_LIMIT} entries): ${errMsg(err)}`,
            );
          } catch {
            // A throwing custom logger must not fail analytics.
          }
          ({ totalEntries, neverHitCount, coldEntryCount, topEntries, sampled } =
            await this.collectAnalyticsViaScan(coldCutoff, topN));
        }
      } else {
        ({ totalEntries, neverHitCount, coldEntryCount, topEntries, sampled } =
          await this.collectAnalyticsViaScan(coldCutoff, topN));
      }

      const hitAtLeastOnceCount = Math.max(0, totalEntries - neverHitCount);

      span.setAttributes({
        'cache.name': this.name,
        'cache.entry_total': totalEntries,
        'cache.entry_never_hit': neverHitCount,
        'cache.entry_cold': coldEntryCount,
        'cache.entry_analytics_sampled': sampled,
      });

      return {
        totalEntries,
        neverHitCount,
        hitAtLeastOnceCount,
        coldEntryCount,
        topEntries,
        coldAfterDays,
        sampled,
      };
    });
  }

  /**
   * Refresh threshold config from Valkey. Returns true on a successful HGETALL,
   * false if the call threw.
   *
   * Field semantics:
   *   - "threshold"            -> updates defaultThreshold
   *   - "threshold:{category}" -> updates categoryThresholds[category]
   *   - "threshold:" (empty)   -> ignored
   *   - non-numeric values     -> ignored
   *   - out-of-range values    -> ignored (must be 0 <= x <= 2)
   *
   * Categories present in memory but absent from the hash fall back to their
   * constructor values (or are removed if no constructor override existed).
   * The default threshold likewise falls back to its constructor value if
   * `threshold` is absent from the hash.
   */
  async refreshConfig(): Promise<boolean> {
    let raw: Record<string, string> | null = null;
    try {
      raw = await this.client.hgetall(this.configKey);
    } catch {
      return false;
    }

    let nextDefault = this._initialDefaultThreshold;
    const nextCategory: Record<string, number> = { ...this._initialCategoryThresholds };

    if (raw) {
      for (const [field, value] of Object.entries(raw)) {
        const parsed = Number(value);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 2) {
          continue;
        }
        if (field === 'threshold') {
          nextDefault = parsed;
        } else if (field.startsWith('threshold:')) {
          const category = field.slice('threshold:'.length);
          if (category.length > 0) {
            nextCategory[category] = parsed;
          }
        }
      }
    }

    this.defaultThreshold = nextDefault;
    this.categoryThresholds = nextCategory;

    // TTL — integer seconds within the canonical bounds. Falls back to the
    // constructor value when absent or invalid.
    let nextTtl = this._initialDefaultTtl;
    if (raw) {
      const ttlRaw = raw['ttl'];
      if (ttlRaw !== undefined && ttlRaw !== null && ttlRaw !== '') {
        const parsed = Number(ttlRaw);
        if (
          Number.isFinite(parsed) &&
          Number.isInteger(parsed) &&
          parsed >= TTL_SECONDS_MIN &&
          parsed <= TTL_SECONDS_MAX
        ) {
          nextTtl = parsed;
        }
      }
    }
    this.defaultTtl = nextTtl;

    return true;
  }

  // -- Internal helpers exposed to package adapters --

  /** @internal Default similarity threshold. */
  get _defaultThreshold(): number {
    return this.defaultThreshold;
  }

  /** @internal Test-only getter. */
  get _categoryThresholds(): Readonly<Record<string, number>> {
    return this.categoryThresholds;
  }

  /** @internal Test-only getter. */
  get _configRefreshIntervalMs(): number {
    return this.configRefreshOptions.intervalMs;
  }

  /**
   * Execute a stable FT.SEARCH for use by adapters (e.g. LangGraph).
   * SORTBY inserted_at ASC gives stable ordering across paginated calls.
   * @internal
   */
  async _searchEntries(filterExpr: string, limit: number, offset: number): Promise<unknown> {
    return this.client.call(
      'FT.SEARCH',
      this.indexName,
      filterExpr,
      'SORTBY',
      'inserted_at',
      'ASC',
      'LIMIT',
      String(offset),
      String(limit),
      'DIALECT',
      '2',
    );
  }

  /**
   * Embed text for use by adapters (e.g. LangGraph semantic search).
   * @internal
   */
  async _embedText(text: string): Promise<{ vector: number[]; durationSec: number }> {
    return this.embed(text);
  }

  // -- Private helpers --

  private startConfigRefresh(): void {
    if (!this.configRefreshOptions.enabled) {
      return;
    }

    const tick = (): void => {
      this.refreshConfig()
        .then((ok) => {
          if (!ok) {
            this.telemetry.metrics.configRefreshFailed.labels({ cache_name: this.name }).inc();
          }
        })
        .catch(() => {
          this.telemetry.metrics.configRefreshFailed.labels({ cache_name: this.name }).inc();
        });
    };

    // Synchronous first refresh: process started immediately after a proposal
    // was applied picks up the change without waiting for the first tick.
    tick();

    this.configRefreshTimer = setInterval(tick, this.configRefreshOptions.intervalMs);
    if (typeof this.configRefreshTimer.unref === 'function') {
      this.configRefreshTimer.unref();
    }
  }

  private async _doInitialize(): Promise<void> {
    return this.traced('initialize', async () => {
      // Captured before the first await, never after: a flush() landing during
      // one of them bumps the generation, and a snapshot taken afterwards
      // would adopt that bump and let this abandoned initialize race the one
      // the flush expects to follow it.
      const gen = this._initGeneration;
      // Runs before the index work so a 'flush' outcome drops the index
      // rather than adopting it and dropping it a moment later.
      await this.checkEmbeddingModel();
      if (this._initGeneration !== gen) {
        return;
      }
      const { dim, hasBinaryRefs, hasUsageFields } = await this.ensureIndexAndGetDimension();
      if (this._initGeneration !== gen) {
        return;
      }
      this._dimension = dim;
      this._hasBinaryRefs = hasBinaryRefs;
      this._hasUsageFields = hasUsageFields;
      // registerDiscovery() may throw SemanticCacheUsageError on a name
      // collision. Mark the cache initialized only after discovery succeeds
      // so a colliding caller cannot subsequently call check()/store()
      // against another owner's keys.
      const manager = await this.registerDiscovery();
      if (this._initGeneration !== gen) {
        if (manager) {
          await manager.stop({ deleteHeartbeat: true });
        }
        return;
      }
      this.discovery = manager;
      this._initialized = true;
      this.startConfigRefresh();
      // Fire analytics init once (not on every flush+initialize cycle)
      this.initAnalyticsSafe().catch(() => {});
    });
  }

  /**
   * Refuse to compare vectors across embedding spaces.
   *
   * The marker a previous run left records which model populated this cache.
   * A mismatch against this process's embedder means every subsequent check()
   * would score against vectors it cannot be compared with.
   */
  private async checkEmbeddingModel(): Promise<void> {
    const read = await readMarker(this.client, this.name);
    if (read.status === 'absent') {
      return;
    }
    if (read.status === 'unreadable') {
      this.warnAboutEmbeddingModel(
        `${read.reason}, so the embedding model behind the existing entries cannot be ` +
          'verified. flush() if you cannot otherwise account for what populated them.',
      );
      return;
    }

    const recorded = read.marker.embedding_model;
    const existing = typeof recorded === 'string' ? recorded : undefined;
    const current = this.embeddingModel;

    if (existing === undefined && current === undefined) {
      this.warnAboutEmbeddingModel(
        'embedding model is not recorded and this embedder is undescribed, so model-change ' +
          'detection is inactive. Wrap embedFn in describeEmbedder() to enable it.',
      );
      return;
    }

    if (existing === undefined) {
      this.warnAboutEmbeddingModel(
        `cache predates embedding-model recording; adopting '${String(current)}' as its model. ` +
          'Entries embedded by an earlier model are indistinguishable — flush() if unsure.',
      );
      return;
    }

    if (current === undefined) {
      this.warnAboutEmbeddingModel(
        `cache was populated with '${existing}' but this embedder is undescribed, so the model ` +
          'cannot be verified. Wrap embedFn in describeEmbedder() to enable detection.',
      );
      return;
    }

    if (existing === current) {
      return;
    }

    if (this.onEmbeddingModelChange === 'throw') {
      throw new EmbeddingModelChangedError(existing, current);
    }

    if (this.onEmbeddingModelChange === 'warn') {
      this.warnAboutEmbeddingModel(
        `embedding model changed from '${existing}' to '${current}'. Similarity scores against ` +
          'existing entries are meaningless until they are replaced or expire.',
      );
      return;
    }

    this.warnAboutEmbeddingModel(
      `embedding model changed from '${existing}' to '${current}'; discarding the cache as ` +
        "configured by onEmbeddingModelChange: 'flush'.",
    );
    await this.dropIndexAndKeys();
  }

  private warnAboutEmbeddingModel(message: string): void {
    if (this.embeddingModelWarned) {
      return;
    }
    this.embeddingModelWarned = true;
    this.logger.warn(`@betterdb/semantic-cache '${this.name}': ${message}`);
  }

  private async registerDiscovery(): Promise<DiscoveryManager | null> {
    if (this.discoveryOptions.enabled === false) {
      return null;
    }
    const metadata = buildSemanticMetadata({
      name: this.name,
      version: PACKAGE_VERSION,
      defaultThreshold: this.defaultThreshold,
      categoryThresholds: this.categoryThresholds,
      uncertaintyBand: this.uncertaintyBand,
      includeCategories: this.discoveryOptions.includeCategories ?? true,
      embeddingModel: this.embeddingModel,
      embeddingDescriptor: this.embedderDescriptor,
    });
    const manager = new DiscoveryManager({
      client: this.client,
      name: this.name,
      metadata,
      heartbeatIntervalMs: this.discoveryOptions.heartbeatIntervalMs,
      onWriteFailed: () => {
        this.telemetry.metrics.discoveryWriteFailed.labels({ cache_name: this.name }).inc();
      },
    });
    await manager.register();
    return manager;
  }

  private async initAnalyticsSafe(): Promise<void> {
    if (this.analyticsInitiated) return;
    this.analyticsInitiated = true;
    try {
      const a = await createAnalytics(this.analyticsOpts);
      if (this.shutdownCalled) {
        await a.shutdown();
        return;
      }
      this.analytics = a;
      await a.init(this.client, this.name, {
        defaultThreshold: this.defaultThreshold,
        uncertaintyBand: this.uncertaintyBand,
        defaultTtl: this.defaultTtl ?? null,
        hasCostTable: !!this.costTable,
        usesDefaultCostTable: this.usesDefaultCostTable,
        embeddingCacheEnabled: this.embeddingCacheEnabled,
        categoryThresholdCount: Object.keys(this.categoryThresholds).length,
        dimension: this._dimension,
      });
      const intervalMs = this.analyticsOpts?.statsIntervalMs ?? 300_000;
      if (!this.shutdownCalled && intervalMs > 0) {
        // Serverless backstop: emit snapshots from request traffic (onActivity)
        // when the interval timer below is frozen between invocations. Both the
        // timer (snapshotTick) and onActivity share one throttle clock in the
        // analytics layer, so a warm invocation can't double-emit.
        this.analytics.registerSnapshot(intervalMs, () => this.captureStatsSnapshot());
        this.statsTimer = setInterval(() => this.analytics.snapshotTick(), intervalMs);
        this.statsTimer.unref();
      }
    } catch {
      // never throw from analytics
    }
  }

  private captureStatsSnapshot(): Promise<void> {
    return this.stats()
      .then((s) => {
        this.analytics.capture('stats_snapshot', {
          hits: s.hits,
          misses: s.misses,
          hit_rate: s.hitRate,
          cost_saved_micros: s.costSavedMicros,
        });
      })
      .catch(() => {});
  }

  private async ensureIndexAndGetDimension(): Promise<{
    dim: number;
    hasBinaryRefs: boolean;
    hasUsageFields: boolean;
  }> {
    try {
      const info = (await this.client.call('FT.INFO', this.indexName)) as unknown[];
      const dim = parseDimensionFromInfo(info);
      const hasBinaryRefs = this.parseHasFieldFromInfo(info, 'binary_refs');
      const hasUsageFields = this.parseHasFieldFromInfo(info, 'hit_count');
      if (dim > 0) return { dim, hasBinaryRefs, hasUsageFields };
      // Couldn't parse dimension from FT.INFO - fall back to probe
      const probeDim = (await this.embed('probe')).vector.length;
      return { dim: probeDim, hasBinaryRefs, hasUsageFields };
    } catch (err) {
      if (err instanceof EmbeddingError) throw err;
      if (!isIndexNotFoundError(err)) {
        throw new ValkeyCommandError('FT.INFO', err);
      }
    }

    // Index doesn't exist - probe dimension and create it fresh
    const dim = (await this.embed('probe')).vector.length;
    try {
      await this.client.call(
        'FT.CREATE',
        this.indexName,
        'ON',
        'HASH',
        'PREFIX',
        '1',
        this.entryPrefix,
        'SCHEMA',
        'prompt',
        'TEXT',
        'NOSTEM',
        'response',
        'TEXT',
        'NOSTEM',
        'model',
        'TAG',
        'category',
        'TAG',
        'binary_refs',
        'TAG',
        'inserted_at',
        'NUMERIC',
        'SORTABLE',
        'temperature',
        'NUMERIC',
        'top_p',
        'NUMERIC',
        'seed',
        'NUMERIC',
        'hit_count',
        'NUMERIC',
        'SORTABLE',
        'last_accessed_at',
        'NUMERIC',
        'SORTABLE',
        'embedding',
        'VECTOR',
        'HNSW',
        '6',
        'TYPE',
        'FLOAT32',
        'DIM',
        String(dim),
        'DISTANCE_METRIC',
        'COSINE',
      );
    } catch (err) {
      throw new ValkeyCommandError('FT.CREATE', err);
    }
    // Fresh index we just created has both usage fields by definition.
    return { dim, hasBinaryRefs: true, hasUsageFields: true };
  }

  /** Check if the index schema has a given identifier field. */
  private parseHasFieldFromInfo(info: unknown[], fieldName: string): boolean {
    for (let i = 0; i < info.length - 1; i += 2) {
      const key = String(info[i]);
      if (key !== 'attributes' && key !== 'fields') continue;
      const attributes = info[i + 1];
      if (!Array.isArray(attributes)) continue;
      for (const attr of attributes) {
        if (!Array.isArray(attr)) continue;
        for (let j = 0; j < attr.length - 1; j++) {
          if (String(attr[j]) === 'identifier' && String(attr[j + 1]) === fieldName) {
            return true;
          }
        }
      }
    }
    return false;
  }

  private rowToEntrySummary(key: string, fields: Record<string, string>): EntrySummary {
    return {
      key,
      hitCount: Number.parseInt(fields['hit_count'] ?? '0', 10) || 0,
      lastAccessedAt: Number.parseInt(fields['last_accessed_at'] ?? '0', 10) || 0,
      insertedAt: Number.parseInt(fields['inserted_at'] ?? '0', 10) || 0,
      category: fields['category'] ?? '',
      model: fields['model'] ?? '',
    };
  }

  private async collectAnalyticsViaSearch(
    coldCutoff: number,
    topN: number,
  ): Promise<{
    totalEntries: number;
    neverHitCount: number;
    coldEntryCount: number;
    topEntries: EntrySummary[];
  }> {
    const countOf = async (filter: string): Promise<number> => {
      const resp = (await this.client.call(
        'FT.SEARCH',
        this.indexName,
        filter,
        'LIMIT',
        '0',
        '0',
      )) as unknown[];
      return Number(resp?.[0] ?? 0);
    };

    // Counts are complements of the positive sets, so a hash that lacks the
    // field counts toward never-hit/cold rather than being invisible. A
    // numeric range never matches a missing field, so entries written before
    // 0.15.0 (no hit_count / last_accessed_at until their first hit after an
    // upgrade) fall outside `@hit_count:[1 +inf]` and `@last_accessed_at:
    // [cutoff +inf]`; `total - matched` therefore counts them as never-hit and
    // cold — the same as the SCAN fallback — until their first hit populates
    // the fields.
    const [totalEntries, hitAtLeastOnceCount, warmCount] = await Promise.all([
      countOf(ALL_ENTRIES_QUERY),
      countOf(HIT_AT_LEAST_ONCE_QUERY),
      // Warm = hit at least once AND accessed at or after the cutoff. Cold is
      // its complement (never hit, strictly older than the cutoff, or missing
      // the fields), matching the scan path's `hitCount === 0 || < coldCutoff`:
      // an entry at exactly `coldCutoff` is warm. The hit_count clause keeps a
      // never-hit entry (last_accessed_at 0) cold even when coldAfterDays puts
      // the cutoff before the Unix epoch.
      countOf(`${HIT_AT_LEAST_ONCE_QUERY} @last_accessed_at:[${coldCutoff} +inf]`),
    ]);
    const neverHitCount = Math.max(0, totalEntries - hitAtLeastOnceCount);
    const coldEntryCount = Math.max(0, totalEntries - warmCount);

    // topN === 0 means the caller wants counts only; skip the SORTBY query.
    // Only entries hit at least once can be "hottest"; the SCAN path applies
    // the same filter so both paths return the same topEntries.
    if (topN === 0) {
      return { totalEntries, neverHitCount, coldEntryCount, topEntries: [] };
    }

    let topResp: unknown;
    try {
      topResp = await this.client.call(
        'FT.SEARCH',
        this.indexName,
        HIT_AT_LEAST_ONCE_QUERY,
        'RETURN',
        '5',
        'hit_count',
        'last_accessed_at',
        'inserted_at',
        'category',
        'model',
        'SORTBY',
        'hit_count',
        'DESC',
        'LIMIT',
        '0',
        String(topN),
        'DIALECT',
        '2',
      );
    } catch (err) {
      // Preserve the server's message (and cause) so the fallback warning in
      // entryAnalytics() shows the real error (e.g. "Unknown index name"),
      // not an opaque sentinel.
      throw new Error(`search-path-failed: ${errMsg(err)}`, { cause: err });
    }
    const topEntries = parseFtSearchResponse(topResp).map((row) =>
      this.rowToEntrySummary(row.key, row.fields),
    );

    return { totalEntries, neverHitCount, coldEntryCount, topEntries };
  }

  private async collectAnalyticsViaScan(
    coldCutoff: number,
    topN: number,
  ): Promise<{
    totalEntries: number;
    neverHitCount: number;
    coldEntryCount: number;
    topEntries: EntrySummary[];
    sampled: boolean;
  }> {
    const NEEDED_FIELDS = [
      'hit_count',
      'last_accessed_at',
      'inserted_at',
      'category',
      'model',
    ] as const;
    const summaries: EntrySummary[] = [];
    // Glob-escape the name (as flush() does) so a cache named `app?` can't
    // count another cache's `appX:entry:*` keys in the sample.
    const pattern = `${escapeGlobPattern(this.name)}:entry:*`;
    let limitReached = false;
    await clusterScan(this.client, pattern, async (keys, nodeClient) => {
      if (limitReached) return false;

      // Clamp batch to the remaining capacity so we never pipeline more than needed
      const remaining = ENTRY_ANALYTICS_LIMIT - summaries.length;
      const batch = keys.length <= remaining ? keys : keys.slice(0, remaining);
      if (batch.length < keys.length) limitReached = true;

      // One pipeline round trip per SCAN batch.
      // HMGET fetches only the 5 fields rowToEntrySummary reads — avoids
      // pulling embedding vectors (~6 KB each), response text, and prompt.
      const pipeline = nodeClient.pipeline();
      for (const key of batch) {
        pipeline.hmget(key, ...NEEDED_FIELDS);
      }
      const results = (await pipeline.exec()) as Array<[Error | null, (string | null)[]]>;

      for (let i = 0; i < batch.length; i++) {
        const [err, values] = results[i] ?? [new Error('no result'), null];
        if (err || !values) continue;
        const fields: Record<string, string> = {};
        NEEDED_FIELDS.forEach((f, j) => {
          if (values[j] != null) fields[f] = values[j]!;
        });
        summaries.push(this.rowToEntrySummary(batch[i], fields));
      }
      // Stop scanning as soon as the sample is full, not after one more batch.
      if (limitReached || summaries.length >= ENTRY_ANALYTICS_LIMIT) {
        limitReached = true;
        return false;
      }
    });

    const totalEntries = summaries.length;
    const neverHitCount = summaries.filter((e) => e.hitCount === 0).length;
    const coldEntryCount = summaries.filter(
      (e) => e.hitCount === 0 || e.lastAccessedAt < coldCutoff,
    ).length;
    const topEntries = summaries
      .filter((e) => e.hitCount >= 1)
      .sort((a, b) => b.hitCount - a.hitCount)
      .slice(0, topN);

    // limitReached is set only when the scan was cut short, so a keyspace
    // that fits under the cap is reported as exact, not sampled.
    return { totalEntries, neverHitCount, coldEntryCount, topEntries, sampled: limitReached };
  }

  /**
   * Hit-path bookkeeping for a single matched key. See
   * {@link recordEntryUsageBatch}.
   */
  private async recordEntryUsage(matchedKey: string): Promise<void> {
    await this.recordEntryUsageBatch([matchedKey]);
  }

  /**
   * Hit-path bookkeeping for every matched key.
   *
   * - `usageTracking.enabled: false` — pre-0.15.0 behaviour: no usage write;
   *   when `defaultTtl` is set, one awaited single-key `EXPIRE` per hit whose
   *   errors propagate to the caller exactly as on master.
   * - Tracking on (default) — the usage write is started but **not awaited**,
   *   so it adds no round trip to `check()` / `checkBatch()` latency. It never
   *   rejects (see {@link trackEntryUsage}); in-flight writes are drained by
   *   `shutdown()`.
   */
  private async recordEntryUsageBatch(matchedKeys: string[]): Promise<void> {
    if (matchedKeys.length === 0) return;
    if (!this.usageTrackingEnabled) {
      if (this.defaultTtl === undefined) return;
      const ttl = this.defaultTtl;
      for (const key of matchedKeys) {
        await this.client.expire(key, ttl);
      }
      return;
    }
    const write = this.trackEntryUsage(matchedKeys).catch(() => {
      // trackEntryUsage never rejects; this guard only keeps a future
      // regression from surfacing as an unhandledRejection.
    });
    this.pendingUsageWrites.add(write);
    void write.finally(() => this.pendingUsageWrites.delete(write));
  }

  /**
   * Waits for every in-flight usage write started by a hit. Called by
   * `shutdown()`; tests use it to observe fire-and-forget writes
   * deterministically.
   * @internal
   */
  async _drainUsageWrites(): Promise<void> {
    while (this.pendingUsageWrites.size > 0) {
      await Promise.allSettled([...this.pendingUsageWrites]);
    }
  }

  /**
   * Best-effort, non-atomic update of per-entry usage counters
   * (`HINCRBY hit_count` + `HSET last_accessed_at`) and TTL refresh
   * (`EXPIRE`, when `defaultTtl` is set) for every matched key. Each key runs
   * one single-key script ({@link RECORD_USAGE_LUA}, sent as `EVALSHA`),
   * guarded by `EXISTS`, so a hit on an entry deleted or expired after
   * FT.SEARCH is a silent no-op rather than resurrecting it.
   *
   * Routing: standalone clients send one pipeline for the whole batch. Entry
   * keys carry no hash tag, so on a cluster they land on different slots and
   * a multi-key pipeline is rejected outright; there each key gets its own
   * pipeline (one single-key script, hence one slot), sent in chunks of
   * {@link CLUSTER_USAGE_CONCURRENCY} with `Promise.allSettled` so one failed
   * key never blocks the others.
   *
   * Cost: every tracked hit is a write to an indexed hash, and Valkey Search
   * re-indexes the document on every write — including its TEXT fields — so
   * one usage write costs on the order of 1–2.5 ms of server time on
   * valkey-bundle 9.1, versus ~70 µs on an unindexed hash. With `defaultTtl`
   * set this is the same cost the sliding-TTL `EXPIRE` already paid before
   * 0.15.0 (Valkey Search re-indexes on `EXPIRE` too). Without `defaultTtl`,
   * hits used to be pure reads and now cost a server-side write: under high
   * hit QPS that occupies the main thread and raises latency for other
   * commands. Set `usageTracking: { enabled: false }` to restore pure-read
   * hits. See README "Performance & tradeoffs".
   *
   * Never rejects: usage tracking and TTL refresh are non-critical on a hit
   * path. Failures are logged once per batch via `logger.warn`; a failed key
   * may miss an increment and its TTL may not refresh — the entry still
   * expires on its previously-set schedule.
   */
  private async trackEntryUsage(matchedKeys: string[]): Promise<void> {
    const now = Date.now().toString();
    // One script call per key — HINCRBY/HSET/EXPIRE run inside it — so each
    // key is exactly one pipeline result tuple.
    const commandsPerKey = 1;
    let failed = 0;
    let firstError: unknown;

    const tally = (keyCount: number, outcome: PromiseSettledResult<PipelineResults>): void => {
      const { failed: f, error } =
        outcome.status === 'rejected'
          ? { failed: keyCount, error: outcome.reason as unknown }
          : countFailedUsageKeys(outcome.value, keyCount, commandsPerKey);
      failed += f;
      if (firstError === undefined && error !== undefined) firstError = error;
    };

    if (!isClusterClient(this.client)) {
      const [outcome] = await Promise.allSettled([this.execEntryUsage(matchedKeys, now)]);
      tally(matchedKeys.length, outcome);
    } else {
      for (let i = 0; i < matchedKeys.length; i += CLUSTER_USAGE_CONCURRENCY) {
        const chunk = matchedKeys.slice(i, i + CLUSTER_USAGE_CONCURRENCY);
        const settled = await Promise.allSettled(
          chunk.map((key) => this.execEntryUsage([key], now)),
        );
        for (const outcome of settled) {
          tally(1, outcome);
        }
      }
    }

    // One warn per batch, not per key, so a broken cluster cannot flood logs.
    if (failed > 0) {
      const firstMsg = errMsg(firstError);
      // NOSCRIPT is not listed: execEntryUsage already retries it with EVAL.
      const hint = /READONLY|unknown command|not allowed|NOPERM/i.test(firstMsg)
        ? ' — hits may be served from a read replica or scripting is blocked; set `usageTracking: { enabled: false }` to stop usage writes'
        : '';
      try {
        this.logger.warn(
          `@betterdb/semantic-cache '${this.name}': failed to record entry usage for ` +
            `${failed}/${matchedKeys.length} key(s); hit_count/last_accessed_at and TTL ` +
            `refresh were skipped: ${firstMsg}${hint}`,
        );
      } catch {
        // A throwing custom logger must not fail the hit.
      }
    }
  }

  /**
   * Sends the usage script for `keys` in one pipeline as `EVALSHA` — one
   * single-key call per key. Any key answered with `NOSCRIPT` (script cache
   * empty on that node: first call, restart, failover, `SCRIPT FLUSH`) is
   * retried once with `EVAL`, which also loads the script for later hits.
   * Async so a synchronous throw while queueing surfaces as a rejection.
   *
   * A `0` result (key already gone) is a no-op, not a failure; only an actual
   * command error — e.g. WRONGTYPE, or ERR on a server or proxy that blocks
   * scripting — counts against the batch.
   */
  private async execEntryUsage(keys: string[], now: string): Promise<PipelineResults> {
    const ttl = this.defaultTtl !== undefined ? String(this.defaultTtl) : '';
    const send = (command: 'EVALSHA' | 'EVAL', batch: string[]): Promise<PipelineResults> => {
      const pipeline = this.client.pipeline();
      const script = command === 'EVALSHA' ? RECORD_USAGE_SHA : RECORD_USAGE_LUA;
      for (const key of batch) {
        pipeline.call(command, script, '1', key, now, ttl);
      }
      return pipeline.exec();
    };

    const results = await send('EVALSHA', keys);
    if (results === null) return results;

    const missing: number[] = [];
    results.forEach(([err], i) => {
      if (err && /^NOSCRIPT/i.test(errMsg(err))) missing.push(i);
    });
    if (missing.length === 0) return results;

    const retried = await send(
      'EVAL',
      missing.map((i) => keys[i]),
    );
    missing.forEach((idx, j) => {
      results[idx] = retried?.[j] ?? [new Error('pipeline returned no results'), null];
    });
    return results;
  }

  /** Resolve a prompt (string or ContentBlock[]) into text + binary refs. */
  private resolvePrompt(prompt: string | ContentBlock[]): { text: string; binaryRefs: string[] } {
    if (typeof prompt === 'string') {
      return { text: prompt, binaryRefs: [] };
    }
    const text = extractText(prompt);
    const binaryRefs = extractBinaryRefs(prompt);
    return { text, binaryRefs };
  }

  /** Wraps embedFn with error handling, duration tracking, and optional embedding cache. */
  private async embed(text: string): Promise<{ vector: number[]; durationSec: number }> {
    // Check embedding cache
    if (this.embeddingCacheEnabled && text) {
      const hash = createHash('sha256').update(text).digest('hex');
      const embedKey = `${this.embedKeyPrefix}${hash}`;
      try {
        const cached = await this.client.getBuffer(embedKey);
        if (cached) {
          this.telemetry.metrics.embeddingCacheTotal
            .labels({ cache_name: this.name, result: 'hit' })
            .inc();
          // Decode Float32 buffer
          const vector: number[] = [];
          for (let i = 0; i < cached.length; i += 4) {
            vector.push(cached.readFloatLE(i));
          }
          return { vector, durationSec: 0 };
        }
      } catch {
        /* ignore cache read errors */
      }
      this.telemetry.metrics.embeddingCacheTotal
        .labels({ cache_name: this.name, result: 'miss' })
        .inc();
    }

    const start = performance.now();
    let vector: number[];
    try {
      vector = await this.embedFn(text);
    } catch (err) {
      throw new EmbeddingError(`embedFn failed: ${errMsg(err)}`, err);
    }
    const durationSec = (performance.now() - start) / 1000;
    this.telemetry.metrics.embeddingDuration.labels({ cache_name: this.name }).observe(durationSec);

    // Store in embedding cache
    if (this.embeddingCacheEnabled && text) {
      const hash = createHash('sha256').update(text).digest('hex');
      const embedKey = `${this.embedKeyPrefix}${hash}`;
      try {
        const buf = encodeFloat32(vector);
        await this.client.set(embedKey, buf, 'EX', this.embeddingCacheTtl);
      } catch {
        /* ignore cache write errors */
      }
    }

    return { vector, durationSec };
  }

  /**
   * Wraps a method body in an OTel span with automatic status, end, and
   * operation duration metric. The span is passed to fn so callers can
   * set attributes - but callers must NOT call span.end() or span.setStatus(),
   * as traced() handles both.
   */
  private async traced<T>(operation: string, fn: (span: Span) => Promise<T>): Promise<T> {
    const start = performance.now();
    return this.telemetry.tracer.startActiveSpan(`semantic_cache.${operation}`, async (span) => {
      try {
        const result = await fn(span);
        span.setStatus({ code: SpanStatusCode.OK });
        return result;
      } catch (err) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: String(err) });
        throw err;
      } finally {
        span.end();
        this.telemetry.metrics.operationDuration
          .labels({ cache_name: this.name, operation })
          .observe((performance.now() - start) / 1000);
      }
    });
  }

  /** Increment stats counters via pipeline. */
  private async recordStat(field: 'hits' | 'misses'): Promise<void> {
    const pipeline = this.client.pipeline();
    pipeline.hincrby(this.statsKey, 'total', 1);
    pipeline.hincrby(this.statsKey, field, 1);
    await pipeline.exec();
  }

  /** Append to the rolling similarity window sorted set and trim to 10,000 entries or 7 days. */
  private async recordSimilarityWindow(
    score: number,
    result: 'hit' | 'miss',
    category: string,
    costSavedMicros: number | null,
  ): Promise<string> {
    const now = Date.now();
    const member = JSON.stringify({
      score,
      result,
      category,
      _n: Math.random(),
      cost_saved_micros: costSavedMicros,
    });
    const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;
    try {
      const pipeline = this.client.pipeline();
      pipeline.zadd(this.similarityWindowKey, now, member);
      pipeline.zremrangebyscore(this.similarityWindowKey, '-inf', sevenDaysAgo);
      pipeline.zremrangebyrank(this.similarityWindowKey, 0, -10001);
      await pipeline.exec();
    } catch {
      /* best effort - never fail on window writes */
    }
    return member;
  }

  /**
   * Track a miss so a subsequent store() can backfill its cost into the
   * similarity-window record. Bounded by a 5-minute TTL on the bookkeeping
   * zset — entries beyond that are pruned on every record and backfill.
   */
  private async recordMissPending(prompt: string, similarityMember: string): Promise<void> {
    const correlationId = correlationIdFor(prompt);
    const now = Date.now();
    const fiveMinutesAgo = now - 5 * 60 * 1000;
    const entry = JSON.stringify({ correlationId, similarityMember });
    try {
      await this.client.zadd(this.missPendingKey, now, entry);
      await this.client.zremrangebyscore(this.missPendingKey, '-inf', `(${fiveMinutesAgo}`);
    } catch {
      /* best effort */
    }
  }

  /**
   * After a successful store(), find the oldest pending miss for the same
   * query and update its similarity-window record with the now-known cost.
   * Best-effort — silently no-op if no pending miss exists or the bookkeeping
   * entry has already been pruned.
   */
  private async applyCostToPendingMiss(prompt: string, costMicros: number): Promise<void> {
    const correlationId = correlationIdFor(prompt);
    const fiveMinutesAgo = Date.now() - 5 * 60 * 1000;
    try {
      await this.client.zremrangebyscore(this.missPendingKey, '-inf', `(${fiveMinutesAgo}`);

      const raw = (await this.client.zrange(
        this.missPendingKey,
        '0',
        '-1',
        'WITHSCORES',
      )) as Array<string>;
      let matchedEntry: string | null = null;
      let matchedSimilarityMember: string | null = null;
      for (let i = 0; i < raw.length; i += 2) {
        const entryStr = raw[i];
        try {
          const parsed = JSON.parse(entryStr) as {
            correlationId: string;
            similarityMember: string;
          };
          if (parsed.correlationId === correlationId) {
            matchedEntry = entryStr;
            matchedSimilarityMember = parsed.similarityMember;
            break;
          }
        } catch {
          /* skip malformed */
        }
      }
      if (matchedEntry === null || matchedSimilarityMember === null) {
        return;
      }

      const rawScore = await this.client.zscore(this.similarityWindowKey, matchedSimilarityMember);
      if (rawScore === null) {
        await this.client.zrem(this.missPendingKey, matchedEntry);
        return;
      }
      const similarityScore = Number(rawScore);
      if (!Number.isFinite(similarityScore)) {
        await this.client.zrem(this.missPendingKey, matchedEntry);
        return;
      }

      const parsedMember = JSON.parse(matchedSimilarityMember) as Record<string, unknown>;
      parsedMember.cost_saved_micros = costMicros;
      const updatedMember = JSON.stringify(parsedMember);

      const updatePipeline = this.client.pipeline();
      updatePipeline.zrem(this.similarityWindowKey, matchedSimilarityMember);
      updatePipeline.zadd(this.similarityWindowKey, similarityScore, updatedMember);
      updatePipeline.zrem(this.missPendingKey, matchedEntry);
      await updatePipeline.exec();
    } catch {
      /* never fail store() because of bookkeeping */
    }
  }

  private assertInitialized(method: string): void {
    if (!this._initialized) {
      throw new SemanticCacheUsageError(
        `SemanticCache.initialize() must be called before ${method}().`,
      );
    }
  }

  private assertDimension(embedding: number[]): void {
    if (embedding.length !== this._dimension) {
      throw new SemanticCacheUsageError(
        `Embedding dimension mismatch: index expects ${this._dimension}, embedFn returned ${embedding.length}. Call flush() then initialize() to rebuild.`,
      );
    }
  }
}

// -- ThresholdEffectiveness types --

export interface ThresholdEffectivenessResult {
  category: string;
  sampleCount: number;
  currentThreshold: number;
  hitRate: number;
  uncertainHitRate: number;
  nearMissRate: number;
  avgHitSimilarity: number;
  avgMissSimilarity: number;
  recommendation: 'tighten_threshold' | 'loosen_threshold' | 'optimal' | 'insufficient_data';
  recommendedThreshold?: number;
  reasoning: string;
}

// --- Judge helpers ---

class JudgeTimeoutError extends Error {
  constructor() {
    super('judgeFn timed out');
    this.name = 'JudgeTimeoutError';
  }
}

function raceWithTimeout<T>(
  p: Promise<T>,
  timeoutMs: number,
  onTimeout?: () => void,
): Promise<T> {
  let timer!: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new JudgeTimeoutError()); // settle the race first so the decision stays timeout_*
      onTimeout?.(); // then cancel the in-flight request
    }, timeoutMs);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}
