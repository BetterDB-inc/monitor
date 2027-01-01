# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- **The AI SDK middleware and the LangChain adapter only store finished
  answers.** Both cached the text of any reply, also when the model was about
  to call a tool, was cut off by the token limit or was blocked. A hit then
  returned "Let me check the weather." as the final answer, without the tool
  call. Because every step of an AI SDK tool loop has the same user text, even
  the first run on an empty cache ended that way.
- The AI SDK middleware no longer looks up or stores a step that follows a tool
  result: the key is the user's text and does not contain that result. Pass
  `extractPrompt` to decide this yourself.
- The AI SDK middleware stores all text parts of a reply, not only the first,
  and a hit reports `finishReason: 'stop'` and zero usage on AI SDK 6 and 7,
  where both were `undefined`.

## [0.15.0] - 2026-12-18

### Added

- **Per-entry hit analytics** — every entry now tracks `hit_count` and
  `last_accessed_at`, updated on each cache hit by a single-key Lua script
  guarded by `EXISTS`, so a hit never recreates a deleted or expired entry.
  `last_accessed_at` only moves forward, so a delayed write from an older hit
  never overwrites a newer timestamp (every hit still increments `hit_count`).
  Never-hit entries always count as cold, even when `coldAfterDays` puts the
  cutoff before the Unix epoch. New
  `entryAnalytics()` method reports total / never-hit / cold entry counts and
  the hottest entries (entries hit at least once).
  When the index includes usage fields, counts use server-side `FT.SEARCH`
  range queries with `LIMIT 0 0` (exact, no materialization; the total is
  `@inserted_at:[-inf +inf]` because Valkey Search rejects a bare `*`);
  `topEntries` uses `@hit_count:[1 +inf] SORTBY hit_count DESC LIMIT 0 topN`.
  Older indexes fall back to `SCAN` + pipelined `HMGET` (5 fields only),
  stopping at 10,000 entries; `sampled: true` on the result marks a capped
  sample. The fallback glob-escapes the cache name in its `SCAN MATCH`
  pattern (as `flush()` does since 0.14.0), so a cache named `app?` never
  counts another cache's `appX:entry:*` keys. New `entry_analytics`
  capability on the discovery marker.
  `EntryAnalyticsOptions`, `EntryAnalyticsResult`, and `EntrySummary`
  exported from the package root.
- `usageTracking: { enabled?: boolean }` option (default `true`). Set
  `enabled: false` to make cache hits pure reads again: no usage script is
  sent, and the sliding TTL is refreshed with a plain `EXPIRE` only when
  `defaultTtl` is set (the pre-0.15.0 behaviour). Use it when serving hits from
  read replicas (where the script fails with `READONLY`), when scripting is
  blocked, or to avoid per-hit write load. `UsageTrackingOptions` is exported
  from the package root and the `@betterdb/ai` facade.

### Changed

- Cache hits now send a usage-tracking write even when `defaultTtl` is not
  configured (one pipeline per matched key on cluster). Previously such a hit
  was a pure read. The write is a single-key script sent as `EVALSHA` (retried
  once as `EVAL` on `NOSCRIPT`) and is not awaited by `check()` /
  `checkBatch()`, so it adds no client round trip; `shutdown()` drains
  in-flight writes. On the server it costs a Valkey Search re-index of the
  entry (~1–2.5 ms on valkey-bundle 9.1) — the same cost the sliding-TTL
  `EXPIRE` already had when `defaultTtl` is set. Servers or proxies that block
  scripting will log the usage-tracking warning instead of updating counters.
  These writes are best-effort and non-atomic; failures are logged once per
  batch via `logger.warn` and never fail the hit. Set
  `usageTracking: { enabled: false }` to restore pure-read hits. Usage-tracking
  failures caused by `READONLY` (replica reads) or blocked scripting now include
  that hint in the warning.
- With usage tracking on and `defaultTtl` set, a failed sliding-TTL refresh on
  a hit (from `check()` or `checkBatch()`) is now logged via `logger.warn`
  instead of being thrown, because the `EXPIRE` runs inside the usage script.
  The entry keeps its previous expiry. With `usageTracking: { enabled: false }`
  the TTL is refreshed with an awaited `EXPIRE` whose errors propagate, as
  before.
- The `entryAnalytics()` SCAN fallback now stops scanning once it has sampled
  10,000 entries, instead of iterating the remaining keyspace into a no-op.
- Cold = `last_accessed_at` strictly older than the cutoff, consistently on
  both the `FT.SEARCH` and `SCAN` paths.
- The FT index schema gains `hit_count NUMERIC SORTABLE` and
  `last_accessed_at NUMERIC SORTABLE`. Existing indexes keep working on the
  `SCAN` fallback. To enable the fast analytics path without losing cached
  entries, drop the index without `DD` and re-initialize a not-yet-initialized
  instance — Valkey Search keeps the documents and backfills the new index:

  ```typescript
  await client.call('FT.DROPINDEX', '<indexName>'); // no DD: keeps entries
  await cache.initialize();                        // recreates index, backfills
  ```

  Existing entries have no `hit_count` or `last_accessed_at` until their first
  hit after the upgrade (the usage script auto-creates them). Until then they
  count as never-hit and cold on both paths: the `FT.SEARCH` counts are
  complements (`total − hit-at-least-once`, `total − warm`), so a hash missing
  the field is counted exactly as the `SCAN` fallback counts it.
  See the README section "Upgrading an index created before 0.15.0".

  **Warning:** `flush()` deletes every cached entry and embedding — only use
  it if you are fine with a cold cache.

## [0.14.0] - 2026-10-30

### Added

- **Judge cancellation via AbortSignal** — the `judgeFn` input now includes a
  `signal: AbortSignal`. The cache creates an `AbortController` per judge
  invocation and aborts it when `timeoutMs` elapses. Forward `signal` to your
  LLM client (`fetch`, OpenAI/Anthropic SDKs) to cancel the in-flight request on
  timeout instead of letting it run to completion and consume API quota. A
  `judgeFn` that ignores `signal` behaves exactly as before.

### Changed

- `JudgeOptions.timeoutMs` JSDoc updated to describe the abort behavior.
- Additive, not breaking for judges that ignore `signal`. Code that calls
  `judgeFn` directly (e.g. custom tests) must now supply `signal`, since the
  type field is required.

### Fixed

- **`flush()` could delete another cache's keys.** The cache name was put into
  the `SCAN MATCH` pattern unescaped, so a cache named e.g. `app?` also matched
  and deleted `appX:*` keys, and a name containing `[` could miss its own keys.
  The name is now glob-escaped in the pattern; key names and the index prefix
  are unchanged.

## [0.13.0] - 2026-08-31

### Added

- **Embedding model change detection** — `initialize()` now compares the
  embedding model recorded in the discovery marker against the model this
  process embeds with, and refuses to serve a cache built in a different
  vector space. Controlled by the new `onEmbeddingModelChange` option:
  `'throw'` (default), `'warn'`, or `'flush'`.
- **Described embedders** — every `create*Embed()` helper now returns a
  `DescribedEmbedFn` carrying provider, model, and the options that change
  the vector space. `describeEmbedder()`, `embedderFingerprint()`, and
  `getEmbedderDescriptor()` are exported so a hand-rolled `embedFn` can opt
  in. Detection is inactive for an undescribed embedder, which warns once.
- **`embedding_model` / `embedding_descriptor`** on the discovery marker,
  omitted when the embedder is undescribed.
- Optional `logger` option (default: `console`) for the operational warnings
  above. Pass `{ warn: () => {} }` to silence them.

### Changed

- **BREAKING (behaviour): changing the embedding model now fails at startup.**
  An operator who swaps embedding model on upgrade previously got silent
  corruption — every `check()` scored against vectors from an incomparable
  space. They now get an `EmbeddingModelChangedError` from `initialize()`
  naming both models. Set `onEmbeddingModelChange: 'warn'` to restore the old
  behaviour, or `'flush'` to discard the cache and start clean. Caches
  written before this release record no model, so upgrading on its own warns
  once and adopts; it does not throw.
- The embedding cache is now namespaced by embedder identity
  (`{name}:embed:{tag}:{hash}`). Existing embedding-cache entries are not
  read after upgrade and expire on their own TTL; cached *responses* are
  untouched.

### Fixed

- The `embed/google` subpath is now exported, so
  `@betterdb/semantic-cache/embed/google` imports resolve (#408).

## [0.12.0] - 2026-07-23

### Fixed

- **Telemetry delivery.** Events carry a user agent so they are no longer
  filtered as bot traffic, and frozen serverless runtimes (AWS Lambda, GCP
  Cloud Functions, Azure Functions) deliver events without a `waitUntil`.
  The release build fails if the telemetry key was not injected (#320).

## [0.11.0] - 2026-07-12

### Added

- **TTL refresh from `__config`** — `refreshConfig()` now reads a `ttl` hash-field
  from `{name}:__config` and updates the effective `defaultTtl` in-memory,
  mirroring the existing `threshold` / `threshold:{category}` refresh. Constructor
  value serves as the fallback when the field is absent; non-numeric,
  non-integer, and out-of-range values (outside `10..86400`) are ignored.
  Pure library-side read; the corresponding propose→apply flow (MCP tool and
  `ttl_adjust` discovery capability) lands in a follow-up once the
  Monitor-side dispatcher case is in place.

## [0.10.0] - 2026-07-09

### Added

- **Google AI (Gemini) embedding provider** — `createGoogleEmbed()` in `embed/google.ts` backs an `EmbedFn` with Google's `embedContent` REST API (default `text-embedding-004`, 768-dim). Configurable `taskType`, optional `title` and `outputDimensionality`, API key via `GOOGLE_API_KEY` or explicit config sent in the `x-goog-api-key` header. Native `fetch`, no SDK dependency; follows the existing Cohere/Voyage provider pattern.

## [0.6.0] - 2026-06-11

### Added

- **Built-in keyword-overlap rerank factory** — `createKeywordOverlapRerank()` returns a rerank function that blends cosine similarity with word overlap. Supports `compare: 'prompt'` (equivalence signal, default) and `compare: 'response'` (relevance signal), with configurable `cosineWeight`.
- **Stored prompt exposed on rerank candidates** — rerank candidates now include a `prompt` key with the stored prompt text (additive).
- **`cachedPrompt` in judge context** — the judge context now carries the stored prompt text alongside the response (reserved, inert by default).
- **Cost instrumentation** — similarity-window entries now record `cost_saved_micros` for hits, and a subsequent `store()` retroactively populates the cost of the preceding miss. Consumed by BetterDB Monitor's cost-weighted threshold recommendations.

### Fixed

- **Miss-pending zset is pruned and flushed** — entries older than the 5-minute bound are pruned on every record, so miss-only traffic cannot grow the bookkeeping zset unbounded; `flush()` now deletes the miss-pending key alongside stats and window keys.

## [0.5.0] - 2026-05-13

### Added

- **LLM-as-judge for borderline hits** — `CacheCheckOptions.judge` accepts a `judgeFn` that adjudicates hits whose cosine distance lands in the uncertainty band (`threshold - uncertaintyBand < score <= threshold`). The judge promotes accepted hits to `confidence: 'high'` and demotes rejected hits to a miss with `nearestMiss` populated. Configurable `timeoutMs` (default 2000) and `onError` (default `'accept'`, fail-open). Direct response to user feedback that single-threshold matching produced too many uncertain borderline returns on chat.betterdb.com.
- New Prometheus metrics `{prefix}_judge_decisions_total{decision}` and `{prefix}_judge_duration_seconds{decision}` with decision labels `accept | reject | error_accept | error_reject | timeout_accept | timeout_reject`.
- New OTel span attributes `cache.judge.invoked`, `cache.judge.decision`, `cache.judge.latency_ms`.
- `JudgeOptions` type exported from the package root.

### Changed

- `nearestMiss.deltaToThreshold` may be `<= 0` when a miss originates from a judge rejection (the score did clear the threshold but the judge said no). Existing miss paths still produce `> 0`. Documented on the type.
- `checkBatch()` throws `SemanticCacheUsageError` when `judge` is supplied, matching the existing handling of `rerank` and `staleAfterModelChange`.

### Breaking changes

None.

## [0.4.0] - 2026-05-04

### Added

- **Periodic config refresh** — `SemanticCache` polls `{name}:__config` on a
  configurable interval (default 30s) and updates `defaultThreshold` and
  `categoryThresholds` in-memory. The first refresh fires synchronously on
  `initialize()` so a freshly-started process picks up an already-applied
  proposal without waiting for the first tick. Configure via the new
  `configRefresh` option; opt out with `configRefresh: { enabled: false }`.
  Hash field semantics: `threshold` → `defaultThreshold`,
  `threshold:{category}` → `categoryThresholds[category]`; out-of-range values
  (`< 0`, `> 2`, NaN) are ignored. New Prometheus counter
  `{prefix}_config_refresh_failed_total`.
- **`refreshConfig()`** — public method returning `boolean` for manual refresh.
- **`threshold_adjust` capability** — added to the discovery marker's
  `capabilities` array. Monitor's apply dispatcher gates on this before writing
  the config hash.
- **`ConfigRefreshOptions`** type exported from the package root.

### Changed

- Constructor values for `defaultThreshold` and `categoryThresholds` are now
  used as fallbacks when corresponding fields are absent from `__config`.

### Behavior change

- A `{prefix}:__config` Valkey hash that previously had no effect now drives
  `defaultThreshold` and `categoryThresholds` at runtime. Audit existing keys
  before upgrading, or set `configRefresh: { enabled: false }` to keep the
  constructor values authoritative.

## [0.3.0] - 2026-04-27

### Added

- **Discovery marker protocol** — on `initialize()` the cache registers itself in a Valkey-side `__betterdb:caches` hash (one entry per cache `name`) and writes a periodic `__betterdb:heartbeat:<name>` key (default 30s). Lets BetterDB Monitor enumerate live caches without inspecting application config. Marker payload contains `type=semantic_cache`, `version`, `prefix`, `protocol_version`, `capabilities` (e.g. `threshold_adjust`), and (opt-out) the configured `defaultThreshold` / `categoryThresholds` / `uncertaintyBand`. New `discovery` option to disable, override the heartbeat interval, or hide category-threshold metadata. New Prometheus counter `{prefix}_discovery_write_failed_total`. New `dispose()` method stops the heartbeat and deletes the heartbeat key without touching cached entries.

## [0.2.0] - 2026-04-24

### Added

- **Cost tracking** - `store()` accepts `inputTokens`, `outputTokens`, and `model` to compute and persist `cost_micros` on the entry. `check()` returns `costSaved` (dollars) on hit and atomically increments `cost_saved_micros` in the stats hash. `stats()` returns `costSavedMicros`.
- **Bundled model price table** - `DEFAULT_COST_TABLE` with pricing for 1,971 models sourced from LiteLLM. Exported from the package root. `useDefaultCostTable` option controls merging. `update:pricing` npm script for refreshing.
- **Binary normalizer** - `normalizer.ts` ported from `agent-cache`: `hashBase64`, `hashBytes`, `hashUrl`, `fetchAndHash`, `passthrough`, `composeNormalizer`, `defaultNormalizer`. All exported from the package root.
- **ContentBlock types** - `TextBlock`, `BinaryBlock`, `ToolCallBlock`, `ToolResultBlock`, `ReasoningBlock`, `BlockHints` in `utils.ts`. All exported from the package root.
- **Multi-modal prompt support** - `check()` and `store()` accept `string | ContentBlock[]`. Text is extracted from `TextBlock` for embedding; binary refs from `BinaryBlock` are stored as a `binary_refs TAG` field and used as a pre-filter on lookup. Backward-compatible: string prompts produce byte-identical behavior.
- **`storeMultipart(prompt, blocks, options?)`** - stores structured `ContentBlock[]` as the cached response under `content_blocks` hash field. `check()` returns `contentBlocks` on hit when available.
- **OpenAI Chat Completions adapter** (`@betterdb/semantic-cache/openai`) - `prepareSemanticParams()` extracts last user message text and binary blocks from `ChatCompletionCreateParams`.
- **OpenAI Responses API adapter** (`@betterdb/semantic-cache/openai-responses`) - `prepareSemanticParams()` for the Responses API input format.
- **Anthropic Messages adapter** (`@betterdb/semantic-cache/anthropic`) - `prepareSemanticParams()` extracts last user message text and binary blocks from `MessageCreateParamsNonStreaming`.
- **LlamaIndex adapter** (`@betterdb/semantic-cache/llamaindex`) - `prepareSemanticParams()` extracts last user `ChatMessage` text and binary content.
- **LangGraph semantic memory store** (`@betterdb/semantic-cache/langgraph`) - `BetterDBSemanticStore` implementing a LangGraph-compatible `BaseStore` interface with `put()`, `get()`, `search()`, `delete()`, and `batch()`. Uses similarity-based retrieval. Distinct from `@betterdb/agent-cache/langgraph` which does exact-match checkpoint persistence.
- **Embedding helpers** - Five `EmbedFn` factory functions as subpath exports: `createOpenAIEmbed` (`/embed/openai`), `createBedrockEmbed` (`/embed/bedrock`), `createVoyageEmbed` (`/embed/voyage`), `createCohereEmbed` (`/embed/cohere`), `createOllamaEmbed` (`/embed/ollama`).
- **Embedding cache** - computed embedding vectors are stored in Valkey (`{name}:embed:{sha256}`) to avoid re-embedding the same text on repeated `check()` calls. Configurable via `embeddingCache.enabled` (default: `true`) and `embeddingCache.ttl` (default: 86400s). New Prometheus counter `{prefix}_embedding_cache_total`.
- **`checkBatch(prompts[], options?)`** - embeds all prompts in parallel and pipelines FT.SEARCH calls for efficient multi-prompt lookups. Results returned in input order.
- **`invalidateByModel(model)`** / **`invalidateByCategory(category)`** - thin wrappers around `invalidate()` for common use cases.
- **Threshold effectiveness recommendations** - `thresholdEffectiveness(options?)` analyzes a rolling sorted-set window (`{name}:__similarity_window`) of up to 10,000 scores over 7 days. Returns `recommendation` (`tighten_threshold`, `loosen_threshold`, `optimal`, `insufficient_data`), `recommendedThreshold`, and a human-readable `reasoning` string. `thresholdEffectivenessAll()` returns one result per category plus an aggregate.
- **Params-aware filtering** - `CacheStoreOptions.temperature`, `topP`, and `seed` stored as NUMERIC fields on entries. Filterable via `check()` filter option (e.g. `'@temperature:[0 0]'`).
- **`staleAfterModelChange`** - `CacheCheckOptions.staleAfterModelChange` and `currentModel`: on hit, if the stored model differs from `currentModel`, the entry is deleted and the result is treated as a miss. New Prometheus counter `{prefix}_stale_model_evictions_total`.
- **Rerank hook** - `CacheCheckOptions.rerank` with `k` and `rerankFn`. Retrieves top-k candidates and passes them to the function. Return -1 to reject all. Threshold is not applied to the reranked pick by default.
- **Cluster-aware `flush()`** - uses `clusterScan()` (ported from `agent-cache`) to iterate entry keys and embedding cache keys across all cluster master nodes.
- **FT.CREATE schema** - index schema now includes `binary_refs TAG`, `temperature NUMERIC`, `top_p NUMERIC`, `seed NUMERIC` alongside existing fields. Migration: `flush()` + `initialize()` rebuilds the schema.
- **13 runnable examples** in `examples/`: `openai`, `openai-responses`, `anthropic`, `llamaindex`, `langchain`, `vercel-ai-sdk`, `langgraph`, `multimodal`, `cost-tracking`, `threshold-tuning`, `embedding-cache`, `batch-check`, `rerank`.
- **PostHog analytics** — optional aggregate usage telemetry (hit rate, cost saved per instance). Baked into the wheel at publish time with a write-only key. Opt out with `BETTERDB_TELEMETRY=false` or `analytics: { disabled: true }`.
- **`shutdown()`** — stops the periodic stats timer and flushes the PostHog queue. Call before process exit.
- **`escapeTag(value)`** — exported utility for safely constructing `FT.SEARCH` TAG filter expressions.
- **Test coverage**: 71 new unit tests across `cost.test.ts`, `multimodal.test.ts`, `features.test.ts`, `embedding-cache.test.ts`, and `adapters/` (4 adapter test files). Total: 99 tests.

### Fixed

- **`checkBatch()`** now records `similarity_score` histogram, `cost_saved_total` Prometheus counter, and `contentBlocks` on hits, and increments stats on pipeline-error entries — fully mirrors `check()` behavior.
- **`binary_refs` filter** uses AND semantics (one `@binary_refs:{…}` clause per ref) rather than OR. Previously a prompt with two images could hit an entry that only contained one of them.
- **`defaultNormalizer`** hashes base64 and bytes to `sha256:…` rather than storing raw data verbatim in TAG fields. Raw base64 image data in a TAG field would degrade indexing performance.
- **Rerank index mapping** — `picked` is validated against the filtered candidates length. An out-of-range return from `rerankFn` is now a miss, not a silent fallback to the top candidate.
- **Threshold near-miss calculation** excludes scores below the threshold (rerank-rejected or stale-evicted entries). Previously these produced negative `avgNearMissDelta`, making `recommendedThreshold < currentThreshold` on a `loosen_threshold` recommendation.
- **`recordSimilarityWindow`** is called after the rerank decision and stale-model check, not before. Pre-decision recording inflated the apparent hit rate in threshold analysis.
- **`openai-responses` user filter** is `role === 'user'` only. The previous `!item.role || role === 'user' || type === 'message'` could select assistant turns as the cache key.
- **Cluster `flush()` and `invalidate()`** now use per-key pipelined `DEL` instead of multi-key `DEL`, avoiding `CROSSSLOT` errors on Valkey Cluster.
- **LangGraph `batch()`** executes writes sequentially to prevent concurrent `delete+put` for the same key from interleaving and leaving duplicates.
- **`checkBatch()`** raises `SemanticCacheUsageError` for `rerank` and `staleAfterModelChange` options rather than silently ignoring them.

## [0.1.0] - 2026-03-21

### Added

- `SemanticCache` class — standalone, framework-agnostic semantic cache for LLM applications backed by Valkey via the `valkey-search` module
- `check(prompt, options?)` — vector similarity lookup returning hit/miss with similarity score, confidence level (`high` | `uncertain` | `miss`), and nearest-miss diagnostics on threshold failures
- `store(prompt, response, options?)` — stores prompt/response pairs with per-entry TTL, category tag, and model tag
- `invalidate(filter)` — batch delete by `valkey-search` filter expression (e.g. `@model:{gpt-4o}`); single `DEL` call for all matching keys
- `stats()` — hit/miss/total counts and hit rate, persisted in Valkey so BetterDB Monitor can poll them independently
- `indexInfo()` — returns index metadata from `FT.INFO`
- `flush()` — drops the FT index and cleans up all entry keys via `SCAN` + `DEL`
- Per-category threshold overrides via `categoryThresholds` option
- Uncertainty band: hits within `uncertaintyBand` of the threshold are flagged `confidence: 'uncertain'`
- Sliding TTL refresh on cache hits when `defaultTtl` is set
- Built-in OpenTelemetry spans on every operation (`semantic_cache.check`, `semantic_cache.store`, `semantic_cache.invalidate`, `semantic_cache.initialize`) with `cache.hit`, `cache.similarity`, `cache.threshold`, `cache.confidence`, `cache.category` attributes
- Four Prometheus metrics via `prom-client`: `{prefix}_requests_total`, `{prefix}_similarity_score`, `{prefix}_operation_duration_seconds`, `{prefix}_embedding_duration_seconds`
- Optional `telemetry.registry` parameter to isolate metrics from the host application's default prom-client registry
- Typed error classes: `SemanticCacheUsageError`, `EmbeddingError`, `ValkeyCommandError`
- Full TypeScript types exported from package root
- 27 tests: 9 unit tests (`utils.test.ts`), 8 adapter tests (`adapters.test.ts`), and 10 integration tests (`SemanticCache.integration.test.ts`); integration tests skip gracefully when Valkey is unreachable

### Valkey Search 1.2 compatibility notes

The following divergences from Redis/RediSearch were discovered during live verification and are handled in the implementation:

1. **`FT.INFO` error message** — Valkey Search 1.2 returns `"Index with name '...' not found in database 0"` rather than `"Unknown Index name"` (Redis/RediSearch convention) or `"no such index"`. The code matches all three patterns for cross-compatibility.
2. **`FT.DROPINDEX DD`** — The `DD` (Delete Documents) flag is not supported in Valkey Search 1.2. Key cleanup is done separately via `SCAN` + `DEL` after dropping the index.
3. **`FT.SEARCH` KNN score aliases** — KNN score aliases (`__score`) cannot be used in `RETURN` or `SORTBY` clauses. Results are returned automatically (without a `RETURN` clause) and pre-sorted by distance.
4. **`FT.INFO` dimension parsing** — The vector field dimension is nested inside an `"index"` sub-array (as `"dimensions"`) rather than exposed at the top-level `DIM` key used by RediSearch.
