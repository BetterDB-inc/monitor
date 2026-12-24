# @betterdb/mcp

[![npm version](https://img.shields.io/npm/v/@betterdb%2Fmcp)](https://www.npmjs.com/package/@betterdb/mcp)
[![total downloads](https://img.shields.io/npm/dt/@betterdb%2Fmcp)](https://www.npmjs.com/package/@betterdb/mcp)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![types](https://img.shields.io/npm/types/@betterdb%2Fmcp)](https://www.npmjs.com/package/@betterdb/mcp)
[![GitHub stars](https://img.shields.io/github/stars/BetterDB-inc/monitor?style=social)](https://github.com/BetterDB-inc/monitor)

Give your AI assistant deep visibility into your Valkey and Redis databases. The BetterDB MCP server connects Claude Code, Cursor, Windsurf, and other [MCP](https://modelcontextprotocol.io)-compatible clients to the [BetterDB](https://betterdb.com) monitoring platform — letting your AI query real-time metrics, diagnose slow commands, detect anomalies, and investigate incidents without leaving your editor.

## See it live in BetterDB Monitor

[BetterDB Monitor](https://github.com/BetterDB-inc/monitor) gives you live dashboards for the AI workloads running on your Valkey:

- **AI Cache & Memory** - hit rate, cost saved, evictions, and index size across all your caches and memory stores, with history.
- **AI Traces** - OpenTelemetry waterfalls for each request, correlated with live Valkey state to explain every cache hit and miss.

![AI Cache & Memory tab in BetterDB Monitor](https://raw.githubusercontent.com/BetterDB-inc/monitor/master/.github/assets/ai-cache-memory.png)

![AI Traces waterfall in BetterDB Monitor](https://raw.githubusercontent.com/BetterDB-inc/monitor/master/.github/assets/ai-traces.png)

Run it self-hosted (`docker run -p 3001:3001 betterdb/monitor`), or use [BetterDB Cloud](https://betterdb.com) - which can also **provision a managed, TLS-enabled Valkey instance (Search module included) in one click**.

## Why BetterDB?

BetterDB is a monitoring and observability platform built for Valkey and Redis providing real-time dashboards, anomaly detection, and operational intelligence for your Valkey and Redis deployments. Unlike tools that only show a live snapshot, BetterDB persists historical metrics, slowlogs, and audit trails — so you can investigate what happened yesterday, not just what's happening now.

Key capabilities exposed through MCP:

- **Real-time health checks** — memory fragmentation, hit rate, replication lag, connected clients
- **Slow command analysis** — slowlog and COMMANDLOG (Valkey 8+) with pattern aggregation
- **Hot key detection** — find cache-busting keys via LFU frequency scores or idle time analysis
- **Cluster-wide visibility** — per-node stats, aggregated slowlogs, and slot-level metrics across all nodes
- **Anomaly detection** — Z-score analysis on memory, CPU, hit rate, and other metrics *(Pro)*
- **Client activity tracking** — connection counts, command distribution, and buffer usage over time
- **ACL audit log** — investigate auth failures and access patterns
- **Latency event history** — track latency trends for specific event types

## Quick Start

### 1. Get a token

In BetterDB, go to **Settings → MCP Tokens** and generate a new token.

### 2. Configure your MCP client

In Claude Code, install the BetterDB plugin and enter your URL and token when prompted:

```bash
claude plugin marketplace add https://raw.githubusercontent.com/BetterDB-inc/monitor/master/.claude-plugin/marketplace.json
claude plugin install betterdb@betterdb
```

For other clients such as OpenAI Codex, or to configure Claude Code by hand, add to your MCP client config:

```json
{
  "mcpServers": {
    "betterdb": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@betterdb/mcp@1.7.0"],
      "env": {
        "BETTERDB_URL": "https://<your-workspace>.app.betterdb.com",
        "BETTERDB_TOKEN": "<your-token>"
      }
    }
  }
}
```

For local development with an existing monitor (token not required):

```json
{
  "mcpServers": {
    "betterdb": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@betterdb/mcp@1.7.0"],
      "env": {
        "BETTERDB_URL": "http://localhost:3001"
      }
    }
  }
}
```

For zero-config local development (auto-starts and manages a monitor process):

```json
{
  "mcpServers": {
    "betterdb": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@betterdb/mcp@1.7.0", "--autostart", "--persist"]
    }
  }
}
```

### 3. Start asking questions

Once connected, your AI assistant can query your databases directly:

- *"What's the health of my production Valkey instance?"*
- *"Show me the slowest commands from the last hour"*
- *"Are there any hot keys causing uneven load?"*
- *"Which cluster node has the highest memory usage?"*
- *"Have there been any anomalies in the last 24 hours?"*
- *"Tune the threshold on my faq-cache — propose a change for me to review"*
- *"Why is the weather_lookup tool's hit rate so low?"*

## Skills

Clients that load skills from a plugin (Connect Apps and other skill-aware clients) pick these up from `skills/<name>/SKILL.md`. They are playbooks for the tools above: which call to make, which arguments a time window needs, and how to read a license sentence or an empty list.

| Skill | Use when |
|---|---|
| `betterdb-triage` | "Is this instance healthy?" or any question before an instance is selected |
| `betterdb-slow-commands` | Slowest commands in a time window |
| `betterdb-hot-keys` | Hot keys or uneven key access |
| `betterdb-memory` | Fragmentation, MEMORY DOCTOR, or time to the memory ceiling |
| `betterdb-latency` | What is slow, fork time, or a latency regression |
| `betterdb-durability` | What a crash would lose, last save, replicas, or cluster vs standalone |
| `betterdb-cache-miss` | Cache hit rate, a trace, or vector index health |

## Configuration

### Environment Variables

| Variable | Default | Description |
|---|---|---|
| `BETTERDB_URL` | `http://localhost:3001` | BetterDB instance URL (port depends on your Docker config) |
| `BETTERDB_TOKEN` | — | MCP token from Settings → MCP Tokens. Required for cloud. Optional for self-hosted: without it, read tools work anonymously; with it, calls act as the token's owner (write tools need an admin's token) and changes they make are recorded under the owner's name in the activity log. Tokens cannot manage members or other tokens |
| `BETTERDB_LOCAL_TOKEN` | — | Token for a monitor started with `--autostart` or `start_monitor` when `BETTERDB_URL` is set to a different monitor. Without it, that monitor gets no token. `BETTERDB_TOKEN` is used when `BETTERDB_URL` is unset or points at the started monitor |
| `BETTERDB_INSTANCE_ID` | — | Pre-select a specific instance (skips `select_instance`) |
| `BETTERDB_TELEMETRY` | on | Set to `false`, `0`, `no` or `off` to turn off telemetry: the MCP server's tool usage events, and a monitor started with `--autostart` or `start_monitor`. Usage events (tool name, success, duration, up to 200 characters of error text) go to the monitor the call was made against, which relays them to BetterDB when its own telemetry is on |
| `BETTERDB_MCP_TELEMETRY` | — | Same values as `BETTERDB_TELEMETRY`, for the MCP server's usage events only. Usage events are off if either variable is off; neither turns them back on |
| `BETTERDB_MONITOR_<NAME>` | — | Passed to a monitor started with `--autostart` or `start_monitor` as `<NAME>`, overriding the inherited value. `PORT` and `STORAGE_TYPE` come from `--port` and `--storage` instead |

### CLI Arguments

| Argument | Default | Description |
|---|---|---|
| `--autostart` | — | Spawn and manage a local BetterDB monitor process on startup. It inherits the MCP server's environment, except `BETTERDB_URL`, `BETTERDB_TOKEN`, `BETTERDB_LOCAL_TOKEN`, `BETTERDB_INSTANCE_ID` and `BETTERDB_MCP_TELEMETRY` |
| `--no-monitor-tools` | — | Do not register `start_monitor` and `stop_monitor` |
| `--persist` | — | Keep the monitor running after the MCP server exits (requires `--autostart`) |
| `--port <number>` | `3001` | Port for the auto-started monitor API |
| `--storage <type>` | `sqlite` | Storage backend: `sqlite` or `memory` |
| `--stop` | — | Stop a previously persisted monitor process and exit |

## Available Tools

### Instance Tools

| Tool | Description |
|---|---|
| `list_instances` | List all registered Valkey/Redis instances with connection status |
| `select_instance` | Select which instance subsequent calls operate on |
| `get_health` | Synthetic health summary — the best starting point for any investigation |
| `get_info` | Full INFO stats, optionally filtered by section |
| `get_slowlog` | Recent slow commands from the slowlog buffer |
| `get_commandlog` | Recent COMMANDLOG entries (Valkey 8+) |
| `get_latency` | Latency event history |
| `get_latency_history` | Detailed history for a specific latency event |
| `get_memory` | MEMORY DOCTOR assessment and MEMORY STATS breakdown |
| `get_clients` | Active client list with connection details |
| `get_hot_keys` | Hot key tracking data from LFU or idle time analysis |
| `get_slowlog_patterns` | Aggregated slowlog patterns with frequency and avg duration |
| `get_commandlog_history` | Persisted COMMANDLOG entries with time range filtering |
| `get_commandlog_patterns` | Aggregated COMMANDLOG patterns |
| `get_anomalies` | Anomaly detection events *(Pro)* |
| `get_retry_amplification` | Live retry-amplification state, last episode and top clients *(Pro)* |
| `get_hot_shards` | Open hot shards on a cluster with their top slots, hot keys and a suggested slot rebalance, or the reason none is suggested, and the hash tags or crowded slots behind it *(Pro)* |
| `get_placement_status` | Slot placement mode of a cluster, the reasons it can't take slot moves, and each shard's load against the median *(Pro)* |
| `list_placement_actions` | Slot-move actions of a cluster with their state, plan and who approved them, filtered by state and time *(Pro)* |
| `approve_placement_action` | Approve a proposed slot move in Approve mode with the moves it shows, and start it; needs an admin token when sign-in is on *(Pro)* |
| `reject_placement_action` | Reject a proposed slot move *(Pro)* |
| `cancel_placement_action` | Cancel the slot migrations of a running placement action *(Pro)* |
| `rollback_placement_action` | Move the slots of a finished placement action back to their source within 24 hours *(Pro)* |
| `get_topology_disagreements` | Where the nodes of a cluster disagree about slot owners, config epochs, failure flags or membership, with the number of views on each side and one line per shard, plus the last check that set out to ask every node when one was run from the Cluster page *(Pro)* |
| `get_topology_divergence` | The last round of cluster view sampling in detail: the sides of each disagreement and the nodes only part of the cluster knows about *(Pro)* |
| `get_rebalance_runs` | Slot rebalances of the cluster that are running, ended in the last hour, or whose rollback is open or ended in the last hour, also after a restart: each run's `actionId` (for `cancel_placement_action` / `rollback_placement_action`), state including `rolling_back`, each move's state, the projected and measured load, the verdict and the rollback. Read-only *(Pro)* |
| `get_actions_inbox` | The Actions inbox: changes BetterDB proposes, is running or made, from native actions, slot moves, cache proposals and scaling recommendations, filtered by open or ended and by kind. Read-only *(Pro)* |
| `get_action` | One native action with its commands, result per node, who started it and, while it is proposed or approved, a fresh safety gate. Read-only *(Pro)* |
| `get_action_kinds` | The mode of each kind of action, what limits it here, who turned on Auto and why it was dropped. Read-only *(Pro)* |
| `get_client_activity` | Time-bucketed client activity from persisted snapshots |
| `get_acl_audit` | ACL audit log entries |
| `get_cluster_nodes` | Cluster node discovery — roles, state (`healthy`, `suspect` or `failed`), slot ranges, whether the monitor collects each node, plus availability zone and shard id on Valkey 9.1+ (older versions: the zone from the connection's zone map) |
| `get_cluster_node_stats` | Per-node performance stats across the cluster |
| `get_cluster_slowlog` | Aggregated slowlog across all cluster nodes |
| `get_slot_stats` | Per-slot key counts and CPU usage (Valkey 8+) |
| `get_slot_migrations` | Slot migrations in progress, asked of every primary, and whether every primary could be read |

### Analytics Tools

| Tool | Description |
|---|---|
| `get_forecast` | Capacity forecast for a metric (`opsPerSec`, `usedMemory`, `cpuTotal`, `memFragmentation`) with projected time to ceiling |
| `get_latency_regressions` | Detected sustained p99 latency regressions vs baseline from the anomaly store *(Pro)* |
| `get_replication_divergence` | Per-replica offset gap series and divergence events for a primary *(Pro)* |
| `get_largest_keys` | Largest keys by measured memory usage from key analytics snapshots *(Pro)* |
| `get_incident_timeline` | Anomaly incidents as ordered timelines with matched sequence patterns and recovery status *(Pro)* |
| `get_key_analytics_summary` | Keyspace totals, hot/cold/stale counts, per-pattern breakdown and databases with stored analytics *(Pro)* |
| `get_key_patterns` | Per-pattern key count, memory, TTL coverage and hot/cold/stale counts; latest snapshot per db, `limit` (max 500) applies to the total *(Pro)* |
| `get_key_pattern_trend` | Time series for one key pattern *(Pro)* |

### Capacity & Scaling Tools

| Tool | Description |
|---|---|
| `get_scaling_readiness` | Current 0-100 scaling readiness score with band, binding dimension and per-dimension breakdown |
| `get_scaling_readiness_history` | Stored readiness scores over time, bucketed to `maxPoints` keeping the lowest score per bucket *(Pro)* |
| `get_cache_size_estimate` | Cache Size Simulator: sampled dataset size, memory state and fitted growth; poll until `status` is `ready` *(Pro)* |

### LLM KV Cache Tools

For deployments running [LMCache](https://github.com/LMCache/LMCache) with a Valkey backend.

| Tool | Description |
|---|---|
| `get_kv_cache_status` | LMCache detection, latest footprint and linked inference engines (credentials redacted) *(Pro)* |
| `get_kv_cache_hit_rate` | Requested vs hit tokens and hit rate, bucketed per engine and per model, merged into at most `maxPoints` (default 150) buckets with the hit rate recomputed; filterable by engine or model *(Pro)* |
| `get_kv_cache_footprint_history` | Stored KV-cache footprint snapshots over time *(Pro)* |

### Security & Fleet Tools

| Tool | Description |
|---|---|
| `get_cve_exposure` | CVEs matching the running version(s), per node, plus advisory dataset health |
| `get_fleet_summary` | Health overview of every registered instance (not scoped to the selected instance) |

### MONITOR Capture Tools

| Tool | Description |
|---|---|
| `list_capture_sessions` | Recent MONITOR capture sessions with status, duration and size |
| `get_capture_cross_reference` | Diff a capture against recent history: new command shapes (top 50), hot-key shifts, slowlog regressions, ACL activity |

### Vector Search Tools

For deployments running the Search module (valkey-search / RediSearch).

| Tool | Description |
|---|---|
| `get_vector_indexes` | Per-index health: document count, memory usage, indexing failures, and percent indexed |
| `get_inference_latency` | FT.SEARCH p50/p95/p99 per vector index plus SLA breach status (SLA fields require Pro) |

### AI Observability Tools

For AI components (semantic caches, agent caches, agent-memory stores, retrieval pipelines) and traces ingested via OpenTelemetry.

| Tool | Description |
|---|---|
| `ai_list_instances` | Superset discovery view of all AI component instances with liveness and latest metrics sample |
| `ai_instance_history` | Stored metrics time-series for one AI component instance (hit rate, cost saved, evictions, threshold, …) |
| `list_ai_traces` | List recent AI application traces (LLM calls, cache lookups, memory recalls, retrieval spans) |
| `get_ai_trace` | Full span waterfall for one trace with timing, parent relationships, and attributes |
| `correlate_ai_trace` | Join a trace's cache/memory spans with live Valkey state to explain misses or stale recalls |

### Connection Management Tools

| Tool | Description |
|---|---|
| `add_connection` | Add a new Valkey/Redis connection to BetterDB |
| `test_connection` | Test connection credentials without persisting |
| `remove_connection` | Remove a connection from BetterDB |
| `set_default_connection` | Set a connection as the active default |

### Monitor Lifecycle Tools

Registered unless `--no-monitor-tools` is set. `start_monitor` runs `npx --yes @betterdb/monitor` as a background process and switches the session to it. The token for a monitor the server switches to (with `--autostart` or `start_monitor`) is `BETTERDB_TOKEN` when `BETTERDB_URL` is unset or points at that monitor (`localhost`, `127.0.0.1` and `::1` count as the same host), and `BETTERDB_LOCAL_TOKEN` otherwise. The selected instance follows the same rule with `BETTERDB_INSTANCE_ID`. `stop_monitor` switches back to the previous monitor, token and instance.

| Tool | Description |
|---|---|
| `start_monitor` | Start a persistent BetterDB monitor background process |
| `stop_monitor` | Stop a previously started persistent monitor process |

### Cache Intelligence Tools

For deployments running [`@betterdb/semantic-cache`](https://www.npmjs.com/package/@betterdb/semantic-cache) or [`@betterdb/agent-cache`](https://www.npmjs.com/package/@betterdb/agent-cache). Caches register themselves in a Valkey-side discovery hash; Monitor exposes them through the tools below.

**Read-only:**

| Tool | Description |
|---|---|
| `cache_list` | List all caches registered for the active instance with hit rate and total ops |
| `cache_health` | Detailed health for one cache; response branches on `cache_type` (semantic_cache vs agent_cache) |
| `cache_threshold_recommendation` | Threshold-tuning recommendation for a semantic_cache, derived from the rolling similarity window |
| `cache_tool_effectiveness` | Per-tool hit rate, cost saved, and TTL recommendation for an agent_cache |
| `cache_similarity_distribution` | Histogram of recent similarity scores for a semantic_cache (20 buckets, width 0.1) |
| `cache_recent_changes` | Recent proposals (any status) for a single cache, so agents can avoid re-proposing |

**Propose changes (advisory — no Valkey writes until approved):**

| Tool | Description |
|---|---|
| `cache_propose_threshold_adjust` | Propose a similarity-threshold change on a semantic_cache (per-category or global) |
| `cache_propose_tool_ttl_adjust` | Propose a per-tool TTL change on an agent_cache |
| `cache_propose_invalidate` | Propose an invalidation; filter shape branches on cache type |

**Approve / reject / list:**

| Tool | Description |
|---|---|
| `cache_list_pending_proposals` | List pending proposals on the active instance, optionally filtered by cache_name |
| `cache_get_proposal` | Fetch a single proposal by id, including its audit trail |
| `cache_approve_proposal` | Approve a pending proposal; synchronously applies the change to Valkey |
| `cache_reject_proposal` | Reject a pending proposal with an optional reason |
| `cache_edit_and_approve_proposal` | Edit a proposal's value (threshold or TTL) and approve in one step; invalidate proposals are not editable |

## Requirements

- Node.js 20+
- A running [BetterDB](https://betterdb.com) instance (cloud or self-hosted), or use `--autostart` to have the MCP server manage one automatically

## Documentation

Full docs: [docs.betterdb.com](https://docs.betterdb.com)

## License

See [LICENSE](https://github.com/BetterDB-inc/monitor/blob/master/LICENSE) for details.
