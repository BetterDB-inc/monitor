# @betterdb/agent-cache

[![npm version](https://img.shields.io/npm/v/@betterdb%2Fagent-cache)](https://www.npmjs.com/package/@betterdb/agent-cache)
[![total downloads](https://img.shields.io/npm/dt/@betterdb%2Fagent-cache)](https://www.npmjs.com/package/@betterdb/agent-cache)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![types](https://img.shields.io/npm/types/@betterdb%2Fagent-cache)](https://www.npmjs.com/package/@betterdb/agent-cache)
[![GitHub stars](https://img.shields.io/github/stars/BetterDB-inc/monitor?style=social)](https://github.com/BetterDB-inc/monitor)

A standalone, framework-agnostic, multi-tier exact-match cache for AI agent workloads backed by [Valkey](https://valkey.io/) (or Redis). Three cache tiers behind one connection: LLM responses, tool results, and session state. Built-in [OpenTelemetry](https://opentelemetry.io/) tracing and [Prometheus](https://prometheus.io/) metrics via `prom-client`. No modules required - works on vanilla Valkey 7+, ElastiCache, Memorystore, MemoryDB, and any Redis-compatible endpoint.

## See it live in BetterDB Monitor

[BetterDB Monitor](https://github.com/BetterDB-inc/monitor) auto-discovers every `@betterdb/agent-cache` instance on your Valkey - zero configuration, the library already registers itself - and turns its stats into live dashboards:

- **AI Cache & Memory** - hit rate, cost saved, evictions, and index size across all your caches and memory stores, with history.
- **AI Traces** - OpenTelemetry waterfalls for each request, correlated with live Valkey state to explain every cache hit and miss.

![AI Cache & Memory tab in BetterDB Monitor](https://raw.githubusercontent.com/BetterDB-inc/monitor/master/.github/assets/ai-cache-memory.png)

![AI Traces waterfall in BetterDB Monitor](https://raw.githubusercontent.com/BetterDB-inc/monitor/master/.github/assets/ai-traces.png)

Run it self-hosted (`docker run -p 3001:3001 betterdb/monitor`), or use [BetterDB Cloud](https://betterdb.com) - which can also **provision a managed, TLS-enabled Valkey instance (Search module included) in one click**.

## Prerequisites

- **Valkey 7+** or Redis 6.2+ (no modules, no RediSearch, no RedisJSON)
- Or **Amazon ElastiCache for Valkey / Redis**
- Or **Google Cloud Memorystore for Valkey**
- Or **Amazon MemoryDB**
- Node.js >= 20

## Installation

```bash
npm install @betterdb/agent-cache
```

You must also have `iovalkey` installed (it is a peer dependency):

```bash
npm install iovalkey
```

## Why @betterdb/agent-cache

As of 2026, no existing caching solution for AI agents provides all three of the following: **multi-tier caching** (LLM responses, tool results, and session state in one package), **built-in observability** (OpenTelemetry spans and Prometheus metrics at the cache operation level), and **no module requirements** (works on vanilla Valkey without RedisJSON or RediSearch). This package fills that gap.

| Capability | @betterdb/agent-cache | LangChain RedisCache | LangGraph checkpoint-redis | AutoGen RedisStore | LiteLLM Redis | Upstash + Vercel AI SDK |
|------------|:---------------------:|:--------------------:|:--------------------------:|:------------------:|:-------------:|:-----------------------:|
| Multi-tier (LLM + Tool + State) | ✅ | ❌ LLM only | ❌ State only | ❌ LLM only | ❌ LLM only | ❌ LLM only (manual) |
| Built-in OTel + Prometheus | ✅ | ❌ | ❌ | ❌ | ⚠️ Partial (hit/miss only) | ❌ |
| No modules required | ✅ | ✅ | ❌ Requires Redis 8 + modules | ✅ | ✅ | ❌ Upstash only |
| Framework adapters | ✅ LangChain, LangGraph, Vercel AI | ❌ LangChain only | ❌ LangGraph only | ❌ AutoGen only | ❌ LiteLLM proxy only | ❌ Vercel AI only |

## Design tradeoffs

### Individual keys vs Redis hashes for session state

Session fields are stored as individual Valkey keys (`{name}:session:{threadId}:{field}`), not as fields inside a single Redis HASH per thread. This allows per-field TTL and atomic operations on individual fields, which matters when different parts of agent state have different freshness requirements. The trade-off is that `getAll()` and `destroyThread()` require a SCAN + pipeline instead of a single `HGETALL` or `DEL`. For typical agent sessions with dozens of fields, this is negligible. For sessions with thousands of fields, a HASH-based approach would be faster for bulk reads.

### Plain JSON strings vs RedisJSON for LangGraph checkpoints

The LangGraph adapter stores checkpoints as plain JSON strings via `SET`/`GET`, not via RedisJSON path operations. This is the decision that makes the adapter work on vanilla Valkey 7+ and every managed service without module configuration. The trade-off is that `list()` with filtering requires SCAN + parse instead of indexed queries. For typical checkpoint volumes (hundreds to low thousands per thread), this is fast enough. `langgraph-checkpoint-redis` uses RedisJSON + RediSearch for O(1) indexed lookups - if you have millions of checkpoints per thread and need filtered listing performance, use that instead. Most agent deployments don't.

### Counter-based stats vs event streams

Cache statistics are stored as atomic counters in a single Valkey hash (`HINCRBY`), not as event streams. This means BetterDB Monitor computes rates by diffing counter values over time windows rather than reading individual events. The trade-off is no per-request event detail - you get aggregate hit rates and cost savings, not a log of every cache operation. For v1, counters are sufficient and simpler to operate. Event streams are planned for a future release for teams that need per-request audit trails.

### Sorted-key canonical JSON for cache key hashing

Tool args and LLM params are serialized with recursively sorted object keys before SHA-256 hashing. This means `{ city: 'Sofia', units: 'metric' }` and `{ units: 'metric', city: 'Sofia' }` produce the same cache key. The trade-off is that serialization is slightly slower than a naive `JSON.stringify`. For the sub-millisecond cost of key computation relative to the seconds saved by a cache hit, this is the right default. If you have a use case where arg order is semantically meaningful (rare), hash the args yourself and pass the hash as `args`.

### Approximate active session tracking

The `active_sessions` Prometheus gauge is approximate - it tracks threads seen via an in-memory Set, incremented on first write, decremented on `destroyThread()`. It does not survive process restarts and may drift if threads expire via TTL without an explicit destroy. For accurate session counts, query Valkey directly with `SCAN`. The gauge is useful for dashboards and alerting on trends, not for precise accounting.

## Quick start

```typescript
import Valkey from 'iovalkey';
import { AgentCache } from '@betterdb/agent-cache';

const client = new Valkey({ host: 'localhost', port: 6379 });

const cache = new AgentCache({
  client,
  tierDefaults: {
    llm:     { ttl: 3600 },
    tool:    { ttl: 300 },
    session: { ttl: 1800 },
  },
});

// LLM response caching
const params = {
  model: 'gpt-4o',
  messages: [{ role: 'user', content: 'What is Valkey?' }],
  temperature: 0,
};

const result = await cache.llm.check(params);

if (!result.hit) {
  const response = await callLlm(params);
  await cache.llm.store(params, response);
}

// Tool result caching
const weather = await cache.tool.check('get_weather', { city: 'Sofia' });
if (!weather.hit) {
  const data = await getWeather({ city: 'Sofia' });
  await cache.tool.store('get_weather', { city: 'Sofia' }, JSON.stringify(data));
}

// Session state
await cache.session.set('thread-1', 'last_intent', 'book_flight');
const intent = await cache.session.get('thread-1', 'last_intent');
```

## Configuration reference

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `client` | `Valkey` | — | iovalkey client instance (required) |
| `name` | `string` | `'betterdb_ac'` | Key prefix for all Valkey keys |
| `defaultTtl` | `number` | `undefined` | Default TTL in seconds. `undefined` = no expiry |
| `tierDefaults.llm.ttl` | `number` | `undefined` | Default TTL for LLM cache entries |
| `tierDefaults.tool.ttl` | `number` | `undefined` | Default TTL for tool cache entries |
| `tierDefaults.session.ttl` | `number` | `undefined` | Default TTL for session entries |
| `costTable` | `Record<string, ModelCost>` | `undefined` | Model pricing for cost savings tracking. Optional. Merges with built-in default table from LiteLLM (overrides default entries for matching keys). Set useDefaultCostTable: false to disable the default. |
| `useDefaultCostTable` | `boolean` | `true` | Use bundled default cost table sourced from LiteLLM. Set to `false` to disable. |
| `telemetry.tracerName` | `string` | `'@betterdb/agent-cache'` | OpenTelemetry tracer name |
| `telemetry.metricsPrefix` | `string` | `'agent_cache'` | Prometheus metric name prefix |
| `telemetry.registry` | `Registry` | default registry | prom-client Registry for metrics |

### ModelCost format

```typescript
{
  'gpt-4o': { inputPer1k: 0.0025, outputPer1k: 0.01 },
  'gpt-4o-mini': { inputPer1k: 0.00015, outputPer1k: 0.0006 },
}
```

### Default cost table

A default cost table sourced from LiteLLM's `model_prices_and_context_window.json` is bundled with the package and refreshed on every release. Cost tracking works out of the box for common models (GPT-4o, Claude, Gemini, and 100+ others).

To override a specific model's pricing without losing the defaults for others:

```typescript
const cache = new AgentCache({
  client,
  costTable: {
    'gpt-4o': { inputPer1k: 0.002, outputPer1k: 0.008 },
  },
});
```

To disable the default table entirely:

```typescript
const cache = new AgentCache({
  client,
  useDefaultCostTable: false,
  costTable: { /* your exact table */ },
});
```

## Cache tiers

### LLM cache

Caches LLM responses by exact match on model, messages, temperature, top_p, max_tokens, and tools.

**Key format:** `{name}:llm:{hash}`

**API:**

```typescript
// Check for cached response
const result = await cache.llm.check({
  model: 'gpt-4o',
  messages: [{ role: 'user', content: 'Hello' }],
  temperature: 0,
});

// Store a response
await cache.llm.store(params, response, {
  ttl: 3600,
  tokens: { input: 10, output: 50 }, // For cost tracking
});

// Invalidate by model
const deleted = await cache.llm.invalidateByModel('gpt-4o');
```

**TTL precedence:** per-call `ttl` > `tierDefaults.llm.ttl` > `defaultTtl`

### Tool cache

Caches tool/function call results by tool name and argument hash.

**Key format:** `{name}:tool:{toolName}:{hash}`

**API:**

```typescript
// Check for cached result
const result = await cache.tool.check('get_weather', { city: 'Sofia' });

// Store a result
await cache.tool.store('get_weather', { city: 'Sofia' }, jsonResult, {
  ttl: 300,
  cost: 0.001, // API call cost in dollars
});

// Set per-tool TTL policy
await cache.tool.setPolicy('get_weather', { ttl: 600 });

// Invalidate all results for a tool
const deleted = await cache.tool.invalidateByTool('get_weather');

// Invalidate specific call
const existed = await cache.tool.invalidate('get_weather', { city: 'Sofia' });
```

**TTL precedence:** per-call `ttl` > tool policy > `tierDefaults.tool.ttl` > `defaultTtl`

### Session store

Key-value storage for agent session state with sliding window TTL.

**Key format:** `{name}:session:{threadId}:{field}`. Thread IDs that contain `:` or `%` are stored as `{name}:session:@{encoded}:{field}` (for example `acme:bob` → `@acme%3Abob`) so they do not collide with legacy layout or nested paths under shorter IDs.

**API:**

```typescript
// Get/set individual fields
await cache.session.set('thread-1', 'last_intent', 'book_flight');
const intent = await cache.session.get('thread-1', 'last_intent');

// Get all fields for a thread
const all = await cache.session.getAll('thread-1');

// Delete a field
await cache.session.delete('thread-1', 'last_intent');

// Destroy entire thread (including LangGraph checkpoints)
const deleted = await cache.session.destroyThread('thread-1');

// Refresh TTL on all fields
await cache.session.touch('thread-1');
```

**TTL behavior:** `get()` refreshes TTL on hit (sliding window). `set()` sets TTL. `touch()` refreshes TTL on all fields.

## Stats and self-optimization

### stats()

Returns aggregate statistics for all tiers:

```typescript
const stats = await cache.stats();
// {
//   llm: { hits: 150, misses: 50, total: 200, hitRate: 0.75 },
//   tool: { hits: 300, misses: 100, total: 400, hitRate: 0.75 },
//   session: { reads: 1000, writes: 500 },
//   costSavedMicros: 12500000, // $12.50 in microdollars (1/1,000,000 of a dollar)
//   perTool: {
//     get_weather: { hits: 200, misses: 50, hitRate: 0.8, ttl: 300 },
//     search: { hits: 100, misses: 50, hitRate: 0.67, ttl: undefined },
//   }
// }
```

### toolEffectiveness()

Returns per-tool effectiveness rankings with recommendations:

```typescript
const effectiveness = await cache.toolEffectiveness();
// [
//   { tool: 'get_weather', hitRate: 0.85, costSaved: 5.00, recommendation: 'increase_ttl' },
//   { tool: 'search', hitRate: 0.6, costSaved: 2.50, recommendation: 'optimal' },
//   { tool: 'rare_api', hitRate: 0.1, costSaved: 0.10, recommendation: 'decrease_ttl_or_disable' },
// ]
```

**Recommendations:**
- `increase_ttl`: Hit rate > 80% and current TTL < 1 hour. Consider longer caching.
- `optimal`: Hit rate 40-80%. Current configuration is working well.
- `decrease_ttl_or_disable`: Hit rate < 40%. Caching may not be effective for this tool.

## Framework adapters

### LangChain

**Zero-config caching** — plug into LangChain's native `cache` option:

```typescript
import { ChatOpenAI } from '@langchain/openai';
import { BetterDBLlmCache } from '@betterdb/agent-cache/langchain';

const model = new ChatOpenAI({
  model: 'gpt-4o-mini',
  cache: new BetterDBLlmCache({ cache }),
});
```

**Tool-schema-aware caching (`CachedChatModel`)** — when your model uses `.bindTools(...)`,
wrap the chat model so bound tool schemas are included in the cache key (unlike
`BetterDBLlmCache`, which only sees `(prompt, llm_string)` via LangChain's `BaseCache`):

```typescript
import { ChatOpenAI } from '@langchain/openai';
import { CachedChatModel } from '@betterdb/agent-cache/langchain';

const base = new ChatOpenAI({ model: 'gpt-4o-mini' });
const model = new CachedChatModel({ model: base, cache });
const withTools = model.bindTools([/* tool definitions */]);
await withTools.invoke(messages); // keys on messages + bound tools
```

`CachedChatModel` implements `bindTools` via `withConfig()` — the same mechanism
`ChatOpenAI` uses internally. What it keys on and what it replays:

- **Key.** Messages (including each message's `name`), bound tools (normalized via
  `convertToOpenAITool`, so Zod tools key on JSON Schema; Anthropic-native
  `{ name, input_schema }` tools are accepted; `strict` is keyed), the effective
  `tool_choice`, and the wrapped model's full `invocationParams()` minus
  transport/runtime keys (`stream`, `stream_options`, `signal`, `timeout`). The model is
  the one the provider receives (`invocationParams().model`, so e.g. `ChatOpenAI`
  `modelKwargs.model` wins over `.model`); a `modelName` option names the entry but the
  effective model is still keyed, and a non-string model id bypasses the cache.
  `AzureChatOpenAI`'s `azureOpenAIApiDeploymentName` is keyed too, since the deployment,
  not `model`, picks the model there. Tools and
  `tool_choice` configured on the wrapped model itself (e.g. `ChatOpenAI` `modelKwargs`)
  are keyed too; if those tools can't be converted, the call bypasses the cache.
  `response_format`, `reasoning_effort`, `stop` / `stop_sequences` and `prompt_cache_key`
  map onto the same fields the OpenAI and Anthropic adapters use; everything else
  (`parallel_tool_calls`, `top_k`, `thinking`, `max_completion_tokens`, …) is keyed
  under `providerParams`.
- **Replay.** Responses are stored as content blocks (text, `reasoning` with its
  signature, tool calls) plus the message's `additional_kwargs`, `response_metadata`
  and `invalid_tool_calls`. A hit rebuilds the same content shape the provider
  returned, so Anthropic extended-thinking tool loops can send a replayed turn back.
  The original message `id` is not replayed: each hit gets a fresh id from LangChain
  (`run-<runId>`), so LangGraph's `messagesStateReducer` appends repeated hits instead
  of merging them. Cached streams replay as a single chunk that carries `tool_call_chunks`.
- **Structured output.** `withStructuredOutput()` binds the schema as one tool forced
  with `tool_choice: "any"` (mapped per provider), and leaves it unforced under
  Anthropic extended thinking, which rejects a forced tool.
- **Tracing and callbacks.** The wrapped model's run is a child of the wrapper's run,
  and the wrapper reports the wrapped model's LangSmith params. Every token handler sees
  each token exactly once, on a hit or a miss, including handlers passed to the
  `CachedChatModel` constructor.

See [`examples/langchain`](./examples/langchain) for a full working example. Sample output:

```
═══ Part 1: LLM Response Caching ═══
Same prompt twice — second call returns from Valkey.

User: What is the capital of Bulgaria?
Assistant: The capital of Bulgaria is Sofia.
  (1032ms)

User: What is the capital of Bulgaria?
Assistant: The capital of Bulgaria is Sofia.
  (1ms)

═══ Part 2: Tool Result Caching ═══
Same tool calls twice — second call skips the API.

  [tool cache MISS] get_weather("Sofia") — calling API
  [tool cache MISS] get_weather("Berlin") — calling API
  (first round done)

  [tool cache HIT] get_weather("Sofia")
  [tool cache HIT] get_weather("Berlin")
  (second round done — both from cache)

── Cache Stats ──
LLM tier:   1 hits / 1 misses (50% hit rate)
Tool tier:  2 hits / 2 misses (50% hit rate)
Cost saved: $0.000006
```

### Vercel AI SDK

```typescript
import { wrapLanguageModel } from 'ai';
import { createOpenAI } from '@ai-sdk/openai';
import { createAgentCacheMiddleware } from '@betterdb/agent-cache/ai';

const openai = createOpenAI({});

const model = wrapLanguageModel({
  model: openai.chat('gpt-4o-mini'),
  middleware: createAgentCacheMiddleware({ cache }),
});
```

The middleware caches both non-streaming (`doGenerate`) and streaming
(`doStream`) calls. On a streaming hit, the cached response is replayed as
a single `text-delta` chunk and the `finish` event includes
`providerMetadata: { agentCache: { hit: true } }` so consumers can
distinguish cached responses from real zero-token calls. Tool-call
responses are not cached to avoid breaking tool-calling workflows.

See [`examples/vercel-ai-sdk`](./examples/vercel-ai-sdk) for a full working example. Sample output:

```
═══ Part 1: LLM Response Caching ═══
Same prompt twice — second call returns from Valkey, zero tokens.

User: What is the capital of Bulgaria?
Assistant: The capital of Bulgaria is Sofia.
  (1032ms | tokens: 14 in / 7 out)

User: What is the capital of Bulgaria?
Assistant: The capital of Bulgaria is Sofia.
  (1ms | tokens: 0 in / 0 out)

═══ Part 2: Tool Result Caching ═══
Same tool calls twice — second call skips the API.

User: What is the weather in Sofia and Berlin?
  [tool cache MISS] get_weather("Sofia") — calling API
  [tool cache MISS] get_weather("Berlin") — calling API
Assistant: Sofia is 30°C, rainy. Berlin is 28°C, rainy.
  (3016ms | tokens: 154 in / 32 out)

User: What is the weather in Sofia and Berlin?
  [tool cache HIT] get_weather("Sofia")
  [tool cache HIT] get_weather("Berlin")
Assistant: Sofia is 30°C, rainy. Berlin is 28°C, rainy.
  (2933ms | tokens: 154 in / 31 out)

── Cache Stats ──
LLM tier:   1 hits / 5 misses (17% hit rate)
Tool tier:  2 hits / 2 misses (50% hit rate)
Cost saved: $0.000006
```

### LangGraph

Works on vanilla Valkey 7+ with no modules. Unlike `langgraph-checkpoint-redis`, this does not require Redis 8.0+, RedisJSON, or RediSearch.

```typescript
import { StateGraph } from '@langchain/langgraph';
import { BetterDBSaver } from '@betterdb/agent-cache/langgraph';

const checkpointer = new BetterDBSaver({ cache });

const graph = new StateGraph({ channels: schema })
  .addNode('agent', agentNode)
  .compile({ checkpointer });
```

See [`examples/langgraph`](./examples/langgraph) for a full working example. Sample output:

```
═══ Part 1: Graph State Persistence ═══
Two separate messages on the same thread — graph resumes from checkpoint.

User [demo-thread-1]: What is the weather in Sofia?
  [tool cache MISS] get_weather("Sofia") — calling API
Assistant: The weather in Sofia is currently sunny with a temperature of 18°C.
  (2328ms)

User [demo-thread-1]: And in Berlin?
  [tool cache MISS] get_weather("Berlin") — calling API
Assistant: The weather in Berlin is currently sunny with a temperature of 27°C.
  (1649ms)

═══ Part 2: LLM + Tool Caching ═══
Same questions on a new thread — LLM and tool results served from cache.

User [demo-thread-2]: What is the weather in Sofia?
Assistant:
  (7ms)

User [demo-thread-2]: And in Berlin?
  [tool cache HIT] get_weather("Sofia")
  [tool cache HIT] get_weather("Berlin")
Assistant: The current weather is as follows:

- **Sofia**: 18°C, sunny
- **Berlin**: 27°C, sunny
  (2871ms)

── Cache Stats ──
LLM tier:   1 hits / 6 misses (14% hit rate)
Tool tier:  2 hits / 2 misses (50% hit rate)
Cost saved: $0.000017
```

## Prometheus metrics

All metric names are prefixed with `agent_cache_` by default (configurable via `telemetry.metricsPrefix`).

| Metric | Type | Labels | Description |
|--------|------|--------|-------------|
| `agent_cache_requests_total` | Counter | `cache_name`, `tier`, `result`, `tool_name` | Total cache requests. `result` is `hit` or `miss` |
| `agent_cache_operation_duration_seconds` | Histogram | `cache_name`, `tier`, `operation` | Duration of cache operations in seconds |
| `agent_cache_cost_saved_total` | Counter | `cache_name`, `tier`, `model`, `tool_name` | Estimated cost saved in dollars from cache hits |
| `agent_cache_stored_bytes_total` | Counter | `cache_name`, `tier` | Total bytes stored in cache |
| `agent_cache_active_sessions` | Gauge | `cache_name` | Approximate number of active session threads |

## OpenTelemetry tracing

Every public method emits an OTel span. Spans require an OpenTelemetry SDK to be configured in the host application.

| Span name | Attributes |
|-----------|------------|
| `agent_cache.llm.check` | `cache.key`, `cache.model`, `cache.hit` |
| `agent_cache.llm.store` | `cache.key`, `cache.model`, `cache.ttl`, `cache.bytes` |
| `agent_cache.llm.invalidateByModel` | `cache.model`, `cache.deleted_count` |
| `agent_cache.tool.check` | `cache.key`, `cache.tool_name`, `cache.hit` |
| `agent_cache.tool.store` | `cache.key`, `cache.tool_name`, `cache.ttl`, `cache.bytes` |
| `agent_cache.tool.invalidateByTool` | `cache.tool_name`, `cache.deleted_count` |
| `agent_cache.session.get` | `cache.key`, `cache.thread_id`, `cache.field`, `cache.hit` |
| `agent_cache.session.set` | `cache.key`, `cache.thread_id`, `cache.field`, `cache.ttl`, `cache.bytes` |
| `agent_cache.session.getAll` | `cache.thread_id`, `cache.field_count` |
| `agent_cache.session.destroyThread` | `cache.thread_id`, `cache.deleted_count` |
| `agent_cache.session.touch` | `cache.thread_id`, `cache.touched_count_approx` |

## BetterDB Monitor integration

Connect [BetterDB Monitor](https://github.com/BetterDB-inc/monitor) to the same Valkey instance and it will automatically detect the agent cache stats hash and surface hit rates, cost savings, and per-tool effectiveness in the dashboard.

On a Valkey cluster, connect Monitor directly to any node: it reads the registry, heartbeat and stats keys on the primaries that own their slots and shows the cache under that connection. There are two exceptions:

- Through an agent, Monitor reads only the node the agent is attached to. A cache whose registry is on another primary is not discovered, and granting the ACL rules on every primary does not change that.
- A node connection that a cluster connection adopted through [auto-registration](https://github.com/BetterDB-inc/monitor/blob/master/docs/cluster-auto-registration.md) shows no caches itself. They are shown under the cluster connection.

### Discovery markers

Starting in `0.5.0`, each `AgentCache` registers itself in a shared `__betterdb:caches` hash on the Valkey instance so Monitor (and other tooling) can enumerate caches without configuration. A 60s-TTL heartbeat is refreshed every 30s, and the registry metadata is re-written on each heartbeat so newly-added tool policies (via `cache.tool.setPolicy(...)`) become visible within 30s. `shutdown()` removes the heartbeat immediately. No sensitive data is ever written — only cache metadata (type, prefix, version, capabilities, tier TTL defaults, tool names with policies).

Registration is fire-and-forget from the constructor — the cache is usable immediately, even if discovery writes fail. For strict collision enforcement (reject construction when another cache type already holds the same `name` on this Valkey), `await cache.ensureDiscoveryReady()` after construction.

Opt out via `AgentCacheOptions.discovery = { enabled: false }`. `heartbeatIntervalMs` and `includeToolPolicies` are also exposed.

If your Valkey runs with ACLs, grant the library's user access to the `__betterdb:*` prefix:

```
ACL SETUSER <user> +@write +@read ~__betterdb:* ~<your-cache-prefix>:*
```

Discovery writes are best-effort — if the ACL denies them, the cache still functions and the `agent_cache_discovery_write_failed_total` counter increments so operators can alert.

### `cache.ensureDiscoveryReady()`

Awaits the in-flight discovery registration. Rejects with `AgentCacheUsageError` if another cache type is registered under the same `name` on this Valkey. Use immediately after construction when you want strict collision enforcement.

## Known limitations

- **LangChain `BetterDBLlmCache` (`cache=`):** tool-schema drift is not reflected in the cache key — LangChain's `BaseCache` interface only exposes `(prompt, llm_string)` to the cache layer. Use `CachedChatModel` (model-level wrapper) when bound tools must be keyed; see the LangChain section above.
- **`CachedChatModel` cache hits carry no token usage.** `LlmCacheResult` does not expose stored token counts, so a rebuilt `AIMessage` has no `usage_metadata`. Cost accounting on hits is handled by the cache's own stats, not by the message.
- **`CachedChatModel` unconvertible tools:** if any bound tool cannot be converted to a JSON-schema cache key (e.g. provider built-in or server tools), caching is skipped for that call (it goes straight to the wrapped model) rather than keying on fewer tools than the model receives. A warning is logged once per process.
- **`CachedChatModel` caches one response per key.** Requests for several completions (`n > 1`) bypass the cache, and a wrapped model that returns more than one generation has all of them returned but none stored.
- **`CachedChatModel` content it cannot replay faithfully is not cached.** Responses whose content holds parts other than text, thinking and tool use (e.g. citations, server-tool results) are returned normally but not stored, since a lossy replay could break the next turn.
- **LangGraph `list()` memory usage:** The `list()` method loads all checkpoint data for a thread into memory before filtering and applying the limit. For typical agent deployments with hundreds of checkpoints per thread, this is acceptable. For threads with thousands of large checkpoints, this causes memory pressure even when requesting `limit: 1`. If you have millions of checkpoints per thread, consider using `langgraph-checkpoint-redis` with Redis 8+ instead.
- **Session `getAll()`:** SCAN-based. Fine for dozens of fields, consider Redis HASH if you have thousands per thread.
- **`active_sessions` gauge:** Approximate and does not survive process restarts.
- **Cluster mode:** Supported. SCAN-based operations (invalidation, flush, session getAll/destroyThread/touch) automatically iterate all master nodes when an iovalkey Cluster client is passed. No configuration changes needed - pass a Cluster instance instead of a standalone Valkey instance and all operations work correctly.

## License

MIT
