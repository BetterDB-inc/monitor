# @betterdb/semantic-cache

[![npm version](https://img.shields.io/npm/v/@betterdb%2Fsemantic-cache)](https://www.npmjs.com/package/@betterdb/semantic-cache)
[![total downloads](https://img.shields.io/npm/dt/@betterdb%2Fsemantic-cache)](https://www.npmjs.com/package/@betterdb/semantic-cache)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![types](https://img.shields.io/npm/types/@betterdb%2Fsemantic-cache)](https://www.npmjs.com/package/@betterdb/semantic-cache)
[![GitHub stars](https://img.shields.io/github/stars/BetterDB-inc/monitor?style=social)](https://github.com/BetterDB-inc/monitor)

A standalone, framework-agnostic semantic cache for LLM applications backed by [Valkey](https://valkey.io/). Uses Valkey's vector search (`valkey-search` module) for similarity matching with built-in [OpenTelemetry](https://opentelemetry.io/) tracing and [Prometheus](https://prometheus.io/) metrics. Full adapter parity with [`@betterdb/agent-cache`](../agent-cache/).

## See it live in BetterDB Monitor

[BetterDB Monitor](https://github.com/BetterDB-inc/monitor) auto-discovers every `@betterdb/semantic-cache` instance on your Valkey - zero configuration, the library already registers itself - and turns its stats into live dashboards:

- **AI Cache & Memory** - hit rate, cost saved, evictions, and index size across all your caches and memory stores, with history.
- **AI Traces** - OpenTelemetry waterfalls for each request, correlated with live Valkey state to explain every cache hit and miss.

![AI Cache & Memory tab in BetterDB Monitor](https://raw.githubusercontent.com/BetterDB-inc/monitor/master/.github/assets/ai-cache-memory.png)

![AI Traces waterfall in BetterDB Monitor](https://raw.githubusercontent.com/BetterDB-inc/monitor/master/.github/assets/ai-traces.png)

Run it self-hosted (`docker run -p 3001:3001 betterdb/monitor`), or use [BetterDB Cloud](https://betterdb.com) - which can also **provision a managed, TLS-enabled Valkey instance with the Search module in one click** - exactly what this library needs.

## Prerequisites

- **Valkey 8.0+** with the `valkey-search` module loaded
- Or **Amazon ElastiCache for Valkey** (8.0+)
- Or **Google Cloud Memorystore for Valkey**
- Node.js >= 20.0.0

## Installation

```bash
npm install @betterdb/semantic-cache iovalkey
```

`iovalkey` is a required peer dependency.

## Why @betterdb/semantic-cache

The only semantic cache library that is simultaneously Valkey-native (explicit handling of `valkey-search` API differences), standalone (no coupling to any AI framework), and has built-in OpenTelemetry + Prometheus instrumentation at the cache operation level.

## Quick Start

```typescript
import Valkey from 'iovalkey';
import { SemanticCache } from '@betterdb/semantic-cache';
import { createOpenAIEmbed } from '@betterdb/semantic-cache/embed/openai';

const client = new Valkey({ host: 'localhost', port: 6399 });

const cache = new SemanticCache({
  client,
  embedFn: createOpenAIEmbed(), // or createVoyageEmbed(), createOllamaEmbed(), etc.
  defaultThreshold: 0.15,       // loosen slightly to catch paraphrases with high confidence
  defaultTtl: 3600,
});

await cache.initialize();

// Store with cost tracking
await cache.store('What is the capital of France?', 'Paris', {
  model: 'gpt-4o-mini',
  inputTokens: 20,
  outputTokens: 5,
});

// Exact match - always high confidence
const exact = await cache.check('What is the capital of France?');
// exact.hit === true
// exact.confidence === 'high'
// exact.similarity === 0.0000
// exact.costSaved === 0.0000085

// Paraphrase - typically 'uncertain' at threshold 0.1, 'high' at threshold 0.15
const paraphrase = await cache.check('What city is the capital of France?');
// paraphrase.hit === true
// paraphrase.confidence === 'high'    // at threshold 0.15
// paraphrase.similarity ~= 0.087      // observed with text-embedding-3-small
// paraphrase.costSaved === 0.0000085
```

## Threshold and Confidence

This library uses **cosine distance** (0-2 scale, lower = more similar):

| Distance | Meaning |
|----------|---------|
| 0.00 | Identical vectors |
| 0.05-0.10 | Strong paraphrase |
| 0.10-0.20 | Loose paraphrase / related topic |
| 1.00 | Orthogonal (unrelated) |

A lookup is a **hit** when `score <= threshold`. The default threshold is `0.1`.

### Confidence levels

| `confidence` | When | What to do |
|---|---|---|
| `high` | `score <= threshold - uncertaintyBand` (e.g. `<= 0.05`) | Return the cached response directly |
| `uncertain` | `threshold - band < score <= threshold` (e.g. `0.05–0.10`) | Return the response but consider flagging for review |
| `miss` | `score > threshold` | No hit - call the LLM |

**With real embeddings (`text-embedding-3-small`):**
- Exact same phrasing: `~0.000` - always `high`
- Close paraphrase ("Which city is the capital of France?"): `~0.08–0.09` - `uncertain` at default `0.1` threshold, `high` at `0.15`
- Loose paraphrase ("France's capital?"): `~0.10–0.15` - typically `miss` at `0.1`, `uncertain` at `0.15`

**Recommended thresholds by use case:**

| Use case | Threshold | Notes |
|---|---|---|
| FAQ / exact match only | `0.05` | Very strict, near-zero false positives |
| Standard Q&A | `0.10` | Default - paraphrases land as `uncertain` |
| Conversational / RAG | `0.15` | Paraphrases hit as `high` confidence |
| Broad search / recall | `0.20` | High hit rate, review uncertain hits |

## LLM-as-judge

When a hit lands in the uncertainty band (`threshold - uncertaintyBand < score <= threshold`), you can supply a `judgeFn` to adjudicate automatically instead of handling `confidence: 'uncertain'` yourself.

```typescript
const result = await cache.check(userPrompt, {
  judge: {
    judgeFn: async ({ prompt, response, signal }) => {
      // Return true to accept (confidence → 'high')
      // Return false to reject (treated as miss with nearestMiss)
      const verdict = await openai.chat.completions.create(
        {
          model: 'gpt-5-mini',
          messages: [
            { role: 'system', content: 'Reply YES or NO only.' },
            { role: 'user', content: `Does this cached response correctly answer the prompt?\nPrompt: ${prompt}\nResponse: ${response}` },
          ],
        },
        { signal }, // forwarded — cancelled if the judge times out
      );
      return verdict.choices[0].message.content?.startsWith('YES') ?? false;
    },
    onError: 'accept',  // fail-open on judge errors (default)
    timeoutMs: 2000,    // per-call timeout (default)
  },
});
```

Forward `signal` to your LLM client so a slow judge call is cancelled on timeout rather than running to completion in the background.

**When the judge is invoked:** only for `confidence === 'uncertain'` hits. High-confidence hits, misses, and the zero-candidates case bypass the judge entirely.

**Accept path:** `result.hit === true`, `result.confidence === 'high'`.

**Reject path:** `result.hit === false`, `result.nearestMiss` populated with `deltaToThreshold <= 0` (use this to distinguish judge rejections from regular misses where `deltaToThreshold > 0`).

**Composing with rerank:** when both `rerank` and `judge` are set, the judge receives the reranked pick's response and similarity score.

**`checkBatch()` does not support `judge`.** Call `check()` individually for prompts that need adjudication.

### CacheCheckOptions reference

| Option | Type | Default | Description |
|---|---|---|---|
| `threshold` | `number` | `defaultThreshold` | Per-request cosine distance threshold override |
| `category` | `string` | — | Category tag for per-category thresholds and metric labels |
| `filter` | `string` | — | FT.SEARCH pre-filter expression (trusted input only) |
| `k` | `number` | `1` | KNN neighbours to fetch (ignored when `rerank` is set) |
| `staleAfterModelChange` | `boolean` | `false` | Evict and miss when stored model differs from `currentModel` |
| `currentModel` | `string` | — | Model to compare against stored entries |
| `rerank` | `RerankOptions` | — | Rerank hook; see `RerankOptions` |
| `judge` | `JudgeOptions` | — | LLM-as-judge for borderline hits; see `JudgeOptions`. Not supported by `checkBatch()`; throws `SemanticCacheUsageError` |

## Configuration Reference

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `name` | `string` | `'betterdb_scache'` | Key prefix |
| `client` | `Valkey` | - | iovalkey client (required) |
| `embedFn` | `EmbedFn` | - | Embedding function (required) |
| `defaultThreshold` | `number` | `0.1` | Cosine distance threshold (0-2) |
| `defaultTtl` | `number` | `undefined` | Default TTL in seconds |
| `categoryThresholds` | `Record<string, number>` | `{}` | Per-category threshold overrides |
| `uncertaintyBand` | `number` | `0.05` | Width of uncertainty band below threshold |
| `costTable` | `Record<string, ModelCost>` | `undefined` | Per-model pricing overrides |
| `useDefaultCostTable` | `boolean` | `true` | Use bundled LiteLLM price table (1,971 models) |
| `normalizer` | `BinaryNormalizer` | `defaultNormalizer` | Binary content normalizer |
| `embeddingCache.enabled` | `boolean` | `true` | Cache computed embeddings in Valkey |
| `embeddingCache.ttl` | `number` | `86400` | Embedding cache TTL (seconds) |
| `usageTracking.enabled` | `boolean` | `true` | Record per-entry hit counters on each hit. Set `false` for pure-read hits (replicas, blocked scripting, write-sensitive deployments) |
| `telemetry.tracerName` | `string` | `'@betterdb/semantic-cache'` | OTel tracer name |
| `telemetry.metricsPrefix` | `string` | `'semantic_cache'` | Prometheus prefix |
| `telemetry.registry` | `Registry` | default | prom-client Registry |

## Cost Tracking

Store token counts at cache-time to get per-hit cost savings:

```typescript
await cache.store('What is the capital of France?', 'Paris', {
  model: 'claude-haiku-4-5',   // looked up in bundled LiteLLM price table
  inputTokens: 42,
  outputTokens: 12,
});

const result = await cache.check('Capital of France?');
console.log(result.costSaved);  // e.g. 0.000064 (dollars saved on this hit)

const stats = await cache.stats();
console.log(stats.costSavedMicros); // cumulative microdollars saved
```

Cost savings scale with the model. Observed values from live examples:
- `gpt-4o-mini`: ~`$0.000006` per hit (cheap model, short responses)
- `claude-haiku-4-5`: ~`$0.000064` per hit (~10x more expensive)
- `gpt-4o`: ~`$0.000100` per hit at 20 input / 5 output tokens

## Adapters

| Import | Class/Function | Description |
|---|---|---|
| `@betterdb/semantic-cache/langchain` | `BetterDBSemanticCache` | LangChain `BaseCache` |
| `@betterdb/semantic-cache/ai` | `createSemanticCacheMiddleware` | Vercel AI SDK middleware |
| `@betterdb/semantic-cache/openai` | `prepareSemanticParams` | OpenAI Chat Completions |
| `@betterdb/semantic-cache/openai-responses` | `prepareSemanticParams` | OpenAI Responses API |
| `@betterdb/semantic-cache/anthropic` | `prepareSemanticParams` | Anthropic Messages API |
| `@betterdb/semantic-cache/llamaindex` | `prepareSemanticParams` | LlamaIndex ChatMessage[] |
| `@betterdb/semantic-cache/langgraph` | `BetterDBSemanticStore` | LangGraph BaseStore |

The LangChain cache and the AI SDK middleware store finished text answers only. A reply that calls a
tool, was cut off or was blocked is never cached, and the middleware also leaves the steps of a tool
loop to the model, because the key is the user's text and does not contain the tool's result.

## Embedding Helpers

| Import | Default model | Dimensions |
|---|---|---|
| `@betterdb/semantic-cache/embed/openai` | `text-embedding-3-small` | 1536 |
| `@betterdb/semantic-cache/embed/bedrock` | `amazon.titan-embed-text-v2:0` | 1024 |
| `@betterdb/semantic-cache/embed/voyage` | `voyage-3-lite` | 512 |
| `@betterdb/semantic-cache/embed/cohere` | `embed-english-v3.0` | 1024 |
| `@betterdb/semantic-cache/embed/ollama` | `nomic-embed-text` | 768 |
| `@betterdb/semantic-cache/embed/google` | `gemini-embedding-2` | 768 |

Every helper returns a *described* embedder: the function carries a
`descriptor` naming the provider, the model, and any option that changes the
vector space. The cache reads it to detect a change of embedding model — see
[Changing the embedding model](#changing-the-embedding-model).

A hand-rolled `embedFn` is still accepted and still works, but detection stays
inactive for it unless you opt in:

```ts
import { describeEmbedder } from '@betterdb/semantic-cache';

const embedFn = describeEmbedder(
  async (text: string) => myProvider.embed(text),
  { provider: 'my-provider', model: 'v2', params: { inputType: 'query' } },
);
```

### Changing the embedding model

Vectors from two embedding models occupy different spaces. Comparing them
produces similarity scores that look ordinary and mean nothing, so swapping
model against a populated cache is silent corruption rather than a visible
failure.

`initialize()` records the model in the discovery marker and compares it on
every subsequent start. When it changes, `onEmbeddingModelChange` decides:

| Value | Behaviour | Use when |
|---|---|---|
| `'throw'` (default) | `initialize()` raises `EmbeddingModelChangedError` naming both models | Always, unless you have a reason not to |
| `'warn'` | Logs and carries on | Mid-migration, and you accept meaningless scores until the old entries expire |
| `'flush'` | Drops the index and every entry, then initializes clean | The cache is cheap to rebuild and you want the switch to be automatic |

```ts
const cache = new SemanticCache({
  client,
  embedFn: createOpenAIEmbed({ model: 'text-embedding-3-large' }),
  onEmbeddingModelChange: 'flush',
});
```

The check needs a described embedder on both sides. A cache written before
this feature records no model: the first start after upgrading warns once and
adopts the current model rather than throwing. An undescribed `embedFn` warns
that detection is inactive — see [Embedding Helpers](#embedding-helpers).

Warnings go to `console` by default; pass `logger: { warn: () => {} }` to
silence them, or your own sink to route them.

### Discovery markers

Starting in `0.2.0`, `initialize()` writes a small advisory record to a shared `__betterdb:caches` hash on the Valkey instance so Monitor (and other tooling) can enumerate caches without configuration. A 60s-TTL heartbeat key is refreshed every 30s; `flush()` and `dispose()` remove the heartbeat immediately. No sensitive data is ever written — only cache metadata (type, prefix, version, capabilities, configured thresholds).

Opt out by passing `discovery: { enabled: false }`. See `SemanticCacheOptions.discovery` for the full set of knobs.

If your Valkey runs with ACLs, grant the library's user access to the `__betterdb:*` prefix:

```
ACL SETUSER <user> +@write +@read ~__betterdb:* ~<your-cache-prefix>:*
```

Discovery writes are best-effort — if the ACL denies them, the cache still functions and the `semantic_cache_discovery_write_failed_total` counter increments so operators can alert.

### `cache.dispose()`

Graceful shutdown: stops the heartbeat and deletes this instance's heartbeat key so Monitor marks the cache offline immediately. Does not drop the index or delete entries. Call from your SIGTERM handler alongside `client.quit()`.

## API

### `cache.initialize()`

Creates or reconnects to the Valkey search index. Must be called before `check()` or `store()`. Safe to call multiple times.

### `cache.check(prompt, options?)`

`prompt` is `string | ContentBlock[]`. Returns `CacheCheckResult`:

| Field | Description |
|---|---|
| `hit` | Whether the nearest neighbour's distance was `<= threshold` |
| `response` | Cached response text. Present on hit |
| `similarity` | Cosine distance (0-2). Present when a candidate was found |
| `confidence` | `'high'` / `'uncertain'` / `'miss'` |
| `costSaved` | Dollars saved on this hit. Present when cost was recorded at store time |
| `contentBlocks` | Structured response blocks. Present when stored via `storeMultipart()` |
| `nearestMiss` | On miss with a candidate: `{ similarity, deltaToThreshold }` |

**Options:** `threshold`, `category`, `filter`, `k`, `staleAfterModelChange`, `currentModel`, `rerank`

### `cache.store(prompt, response, options?)`

`prompt` is `string | ContentBlock[]`. Returns the Valkey key.

**Options:** `ttl`, `category`, `model`, `metadata`, `inputTokens`, `outputTokens`, `temperature`, `topP`, `seed`

### `cache.storeMultipart(prompt, blocks, options?)`

Stores structured `ContentBlock[]` as the response. On hit, `check()` returns `contentBlocks`.

### `cache.checkBatch(prompts[], options?)`

Pipelined multi-prompt lookups. ~50-70% faster than sequential `check()` calls. Returns results in input order.

### `cache.invalidate(filter)`

Delete entries matching a `valkey-search` filter (e.g. `'@model:{gpt-4o}'`).

### `cache.invalidateByModel(model)` / `cache.invalidateByCategory(category)`

Convenience wrappers around `invalidate()`.

### `cache.stats()`

Returns `{ hits, misses, total, hitRate, costSavedMicros }`.

### `cache.indexInfo()`

Returns `{ name, numDocs, dimension, indexingState }`.

### `cache.flush()`

Drops the index and all entries. Call `initialize()` again to rebuild. Also stops the discovery heartbeat and deletes its heartbeat key, but preserves the registry entry in `__betterdb:caches` so Monitor retains history.

### `cache.shutdown()`

Stops the analytics client, cancels the stats snapshot timer, and disposes the discovery heartbeat. Safe to call multiple times.

### `cache.dispose()`

Graceful shutdown of the discovery layer for in-process caches without destroying data. Stops the discovery heartbeat and deletes the heartbeat key; does not touch the index or entries.

### `cache.entryAnalytics(options?)`

Per-entry usage analytics: how many stored entries have ever been returned as a hit, which entries are hottest, and how many are cold (never hit, or not accessed within `coldAfterDays`). Use this to find dead-weight entries when sizing TTLs and keeping the HNSW index lean.

```typescript
const a = await cache.entryAnalytics({ topN: 5, coldAfterDays: 14 });
console.log(`${a.neverHitCount} of ${a.totalEntries} entries have never been hit`);
console.log('hottest:', a.topEntries.map((e) => `${e.key} (${e.hitCount})`));
```

Returns `totalEntries`, `neverHitCount`, `hitAtLeastOnceCount`, `coldEntryCount`,
`topEntries` (entries hit at least once, sorted by `hitCount` descending, capped
at `topN`), the `coldAfterDays` value applied, and `sampled`.

When the FT index was created with the `hit_count` / `last_accessed_at` sortable
fields, counts use server-side `FT.SEARCH` range queries with `LIMIT 0 0` (exact,
no materialization) and `topEntries` uses `@hit_count:[1 +inf]` with
`SORTBY hit_count DESC LIMIT 0 topN`. Valkey Search rejects a bare `*` query, so
the total is counted as `@inserted_at:[-inf +inf]` — every writer sets
`inserted_at`. `sampled` is `false`.

Older indexes fall back to `SCAN` + pipelined `HMGET` (fetching only the 5
analytics fields). The scan stops at 10,000 entries; when it does, `sampled` is
`true` and the counts describe the entries scanned first (the first master on a
cluster), not the whole cache. Rebuild the index to enable exact counts — see
below.

Entries written or hit only through the Python SDK (`betterdb-semantic-cache`)
do not record `hit_count` / `last_accessed_at` yet, so they count as never-hit
and cold. Parity is tracked in
[#541](https://github.com/BetterDB-inc/monitor/issues/541).

#### Upgrading an index created before 0.15.0

Drop the index **without** `DD` and re-initialize. Valkey Search does not
delete documents on `FT.DROPINDEX`, so every cached entry and embedding stays
in place; `initialize()` recreates the index with the new schema and Valkey
Search backfills it from the existing hashes.

```typescript
await client.call('FT.DROPINDEX', '<indexName>'); // no DD: keeps entries
await cache.initialize();                        // recreates index, backfills
```

- Run this on a `SemanticCache` instance that has **not** been initialized
  yet — `initialize()` is memoized, so calling it again on an initialized
  instance does nothing. A one-off script or the start of a deploy works.
- The embedding-model check reads the discovery marker, not the index, so
  dropping the index does not make `initialize()` treat existing entries as an
  embedding-model mismatch.
- Until the index is recreated, `check()` from other processes fails with
  "index not found"; until the backfill finishes, lookups can miss entries
  that are still being indexed.
- Existing entries have no `hit_count` or `last_accessed_at` field until their
  first hit after the upgrade (the usage script then creates them). Until then
  they count as never-hit and cold on both analytics paths — the `FT.SEARCH`
  counts are complements (`total − hit-at-least-once`, `total − warm`), so a
  hash missing the field is counted exactly as the `SCAN` fallback counts it.

> **Warning:** `flush()` deletes every cached entry and embedding — only use
> it if you are fine with a cold cache. `flush()` + `initialize()` also
> rebuilds the schema, but starts from an empty cache.

#### Performance & tradeoffs

Each genuine cache hit runs a small Lua script (sent as `EVALSHA`, falling back
to `EVAL` once if the server has not cached it) that, only if the entry still
exists, bumps `hit_count`, sets `last_accessed_at` and refreshes the TTL if
configured. `check()` and `checkBatch()` do not wait for it: the write is sent
in the background and adds no round trip to the hit. `shutdown()` waits for
in-flight writes. A hit on an entry that was deleted or expired in the meantime
is a no-op, so tracking never recreates it. These writes are best-effort and not
atomic: failures are logged once per batch via `logger.warn` and never fail the
hit.

The cost is on the server. Every write to an indexed hash makes Valkey Search
re-index the document, including its TEXT fields (`prompt`, `response`). On
valkey-bundle 9.1 one usage write costs roughly 1–2.5 ms of server time,
versus ~70 µs on an unindexed hash, and a burst of tracked hits delays other
commands on the same server while it runs.

- **With `defaultTtl` set** this is cost-neutral: before 0.15.0 every hit
  already sent an `EXPIRE`, which Valkey Search re-indexes the same way. The
  usage script replaces that `EXPIRE`.
- **Without `defaultTtl`** a hit used to be a pure read and is now a server-side
  write. At high hit QPS that is real main-thread time, plus AOF and
  replication traffic. If that matters for your deployment, set
  `usageTracking: { enabled: false }` (below).

#### Disabling usage tracking

Usage tracking is on by default. Turn it off to make cache hits pure reads again:

```typescript
const cache = new SemanticCache({
  client,
  embedFn,
  name: 'my_cache',
  usageTracking: { enabled: false },
});
```

With tracking disabled, a hit sends no usage script. If `defaultTtl` is set, the
sliding TTL is still refreshed with a plain `EXPIRE` (the pre-0.15.0
behaviour). Otherwise a hit performs no write at all. `entryAnalytics()` still
works, but counters stop advancing.

Disable it when:

- **You read from replicas.** The usage script is a write and fails with
  `READONLY` on a replica. The hit is still returned, but every batch logs a warning and no
  counters are recorded. (Note that `EXPIRE` with `defaultTtl` is also a write
  and fails on a replica the same way it did before 0.15.0.)
- **Scripting is blocked** by your server, proxy, or ACL.
- **You have no `defaultTtl` and high hit QPS**, and the per-hit re-index cost
  described above is unacceptable.

### `cache.thresholdEffectiveness(options?)`

Analyzes the rolling similarity score window (last 10,000 entries, up to 7 days) and returns:

```typescript
{
  recommendation: 'tighten_threshold' | 'loosen_threshold' | 'optimal' | 'insufficient_data',
  recommendedThreshold?: number,  // present when recommendation is tighten/loosen
  reasoning: string,              // human-readable explanation
  hitRate: number,
  uncertainHitRate: number,       // >20% triggers tighten recommendation
  nearMissRate: number,           // >30% with avg delta <0.03 triggers loosen
  // ...
}
```

### `cache.thresholdEffectivenessAll(options?)`

Returns one result per category seen in the window, plus one aggregate `'all'` result.

## Observability

### Prometheus Metrics

| Metric | Type | Labels | Description |
|--------|------|--------|-------------|
| `{prefix}_requests_total` | Counter | `cache_name`, `result`, `category` | `result`: `hit`, `miss`, `uncertain_hit` |
| `{prefix}_similarity_score` | Histogram | `cache_name`, `category` | Cosine distance per lookup |
| `{prefix}_operation_duration_seconds` | Histogram | `cache_name`, `operation` | End-to-end latency |
| `{prefix}_embedding_duration_seconds` | Histogram | `cache_name` | Time in `embedFn` |
| `{prefix}_cost_saved_total` | Counter | `cache_name`, `category` | Dollars saved from hits |
| `{prefix}_embedding_cache_total` | Counter | `cache_name`, `result` | Embedding cache hit/miss |
| `{prefix}_stale_model_evictions_total` | Counter | `cache_name` | Evictions from `staleAfterModelChange` |

### OpenTelemetry

Every public method emits an OTel span. Requires an OpenTelemetry SDK in the host application.

## Examples

Runnable examples in [examples/](./examples/). All examples connect to `localhost:6399` by default (override via `VALKEY_HOST` / `VALKEY_PORT`).

| Example | API key needed | What it shows |
|---|---|---|
| `basic/` | Voyage AI (or `--mock`) | Core store/check/invalidate |
| `openai/` | OpenAI | Chat Completions + cost tracking |
| `openai-responses/` | OpenAI | Responses API adapter |
| `anthropic/` | Anthropic + OpenAI | Messages API, high cost savings (~$0.000064/hit) |
| `llamaindex/` | OpenAI | ChatMessage[] adapter |
| `langchain/` | OpenAI | BetterDBSemanticCache + ChatOpenAI |
| `vercel-ai-sdk/` | OpenAI | createSemanticCacheMiddleware |
| `langgraph/` | None | BetterDBSemanticStore memory |
| `multimodal/` | None | ContentBlock[] with text + image |
| `cost-tracking/` | None | Cost savings with mock embedder |
| `threshold-tuning/` | None | thresholdEffectiveness() |
| `embedding-cache/` | None | Embedding cache on/off comparison |
| `batch-check/` | None | checkBatch() vs sequential |
| `rerank/` | None | Top-k rerank hook |

## Client Lifecycle

SemanticCache does **not** own the iovalkey client:

```typescript
const client = new Valkey({ host: 'localhost', port: 6399 });
const cache = new SemanticCache({ client, embedFn });
// ... use cache ...
await client.quit();
```

## Known Limitations

### Cluster mode

Load `valkey-search` with `--use-coordinator` on every node. With the coordinator running, a single `FT.CREATE` propagates the index to all masters and `FT.SEARCH` fans out across shards; without it each node only creates and searches its own index, so results are silently partial.

`flush()` fans out via `clusterScan()` across all master nodes and `invalidate()` deletes what `FT.SEARCH` returns from every shard. Both delete one key per command, because a cluster rejects a multi-key `DEL` with `CROSSSLOT` — the keys carry no hash tag, so they scatter across slots by design.

### Streaming

`store()` requires a complete response string. The Vercel AI SDK adapter does not implement `wrapStream`. Accumulate the full streamed response before calling `store()`.

### Schema migration (v0.1 -> v0.2)

v0.2.0 added `binary_refs`, `temperature`, `top_p`, `seed` fields to the index schema. Existing v0.1.0 indexes operate in text-only mode until `flush()` + `initialize()` rebuilds the schema.

## License

MIT
