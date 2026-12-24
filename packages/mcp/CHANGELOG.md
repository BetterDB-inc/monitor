# Changelog

All notable changes to `@betterdb/mcp` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.10.0] - 2026-12-24

Needs a BetterDB Monitor with the matching `/mcp/instance/:id/actions` routes;
older monitors answer the new tools with "unavailable".

### Added

- **3 read-only tools for the Actions inbox** *(Pro)*:
  - `get_actions_inbox`: every proposed, running and ended change from every
    pipeline (native actions, slot moves, cache proposals, scaling
    recommendations), filtered by open or ended and by kind, paged. The
    monitor caps how much it reads from each source (500 items), so the oldest
    ended ones can be missing.
  - `get_action`: one native action with its result per node and, while it is
    proposed or approved, a fresh safety gate.
  - `get_action_kinds`: the mode, support, Auto opt-in and Auto drop of each
    kind.

## [1.9.0] - 2026-12-15

Needs a BetterDB Monitor with the matching `/mcp` routes for the new tools;
older monitors answer them with "unavailable", or say the monitor predates
them instead of reporting a missing instance.

### Added

- **13 read-only tools** for monitor features that agents could not reach yet:
  - Capacity & scaling: `get_scaling_readiness` (current 0-100 score, band,
    binding dimension and breakdown), `get_scaling_readiness_history`
    *(Pro)*, `get_cache_size_estimate`: Cache Size Simulator snapshot with
    sampled dataset size (95% CI, per type) and fitted growth *(Pro)*.
  - LLM KV cache (LMCache): `get_kv_cache_status`, `get_kv_cache_hit_rate`,
    `get_kv_cache_footprint_history` *(Pro)*. Engine scrape URLs and errors
    come with credentials and query values masked.
  - Security & fleet: `get_cve_exposure` (per-node CVE matches plus advisory
    dataset health) and `get_fleet_summary`.
  - Key analytics: `get_key_analytics_summary` (multi-database aware),
    `get_key_patterns`, `get_key_pattern_trend` *(Pro)*.
  - MONITOR captures: `list_capture_sessions` and
    `get_capture_cross_reference`, both scoped to the selected instance.
- History tools take `maxPoints` (default 150, 2-1000) and return a
  `sampling` block:
  - `get_scaling_readiness_history` splits the range into at most `maxPoints`
    buckets and keeps the lowest score of each, so dips are never dropped.
  - `get_kv_cache_hit_rate` merges buckets: token counters are summed and the
    hit rate is recomputed per merged bucket. With more engine/model series
    than `maxPoints`, the busiest series are kept and the rest are counted in
    `sampling.omittedSeries`.
  - `get_kv_cache_footprint_history` and `get_key_pattern_trend` return an
    evenly spaced subset of the stored points, first and last kept.
- `get_key_patterns` ranks every pattern of the latest snapshot of each
  database by key count before applying `limit` (max 500, to the total), and
  returns `totalPatterns`.
- `get_capture_cross_reference` returns the 50 most frequent new command
  shapes with `newShapesOmitted`, and truncates EVAL script bodies.
- `get_cache_size_estimate` only reads the current estimate; `refresh=true`
  starts a sampling job through a separate POST route (10 calls/min).
- `get_topology_divergence`: the last round of cluster view sampling in
  detail, with the two sides of each disagreement and the nodes only part of
  the cluster knows about. Node lists are capped at 25 and other lists at 50
  entries, with the full counts. *(Pro)*
- `get_slot_migrations`: the slot migrations in progress on a cluster, asked
  of every primary. `complete` is false when some of them could not be read.
- `get_rebalance_runs`: the slot rebalances of a cluster that are running or
  ended in the last hour, or whose rollback is open or ended in the last hour,
  also after a monitor restart, with the state of each move, the projected and
  measured load, the verdict, the rollback and the `actionId` to pass to
  `cancel_placement_action` or `rollback_placement_action`. The tool itself is
  read-only: it reads nothing from the cluster, writes nothing and does not
  share the email of the person who started a run. *(Pro)*

### Changed

- The 13 read-only tools above return compact JSON (no indentation).
- A `404` without a message (the monitor's production catch-all) is reported
  as "this monitor build does not include it", like Nest's `Cannot GET`.
- `get_cache_size_estimate`, `get_cve_exposure`,
  `get_capture_cross_reference` and the history tools are rate-limited; their
  descriptions state the load each call puts on the instance.

## [1.8.0] - 2026-12-08

Needs BetterDB Monitor 0.58.0 or later for the new tools; older monitors answer
them with `404`.

### Added

- `list_placement_actions`: the slot-move actions of a cluster, newest first,
  with their state (`proposed`, `approved`, `running`, `verifying`,
  `succeeded`, `ineffective`, `rolled_back` and the others), plan, verdict
  and who approved them. Filter by state and creation time, and page with
  `cursor` and `limit`. *(Pro)*
- `approve_placement_action`: approve a proposed slot move in Approve mode
  and start it. Pass `moves` exactly as `plan.moves` shows them; if the plan
  changed since it was read, nothing moves and the tool returns
  `plan_changed`. Needs an admin token when sign-in is on. *(Pro)*
- `reject_placement_action`: reject a proposed slot move. For 30 minutes no
  plan is proposed that sends any of its slots to the same target. *(Pro)*
- `cancel_placement_action`: cancel the slot migrations of a running
  placement action. Slots already moved stay where they are. *(Pro)*
- `rollback_placement_action`: move the slots of a finished placement action
  back to their source, within 24 hours of the move or of a failed or blocked
  rollback. *(Pro)*

### Changed

- `get_placement_status` describes the Approve and Auto modes and the new
  fields: `connectionName`, `autoOptIn`, `autoDrop`, `autoWarmUntil`,
  `autoHold` and `pausedAt`. It also lists the new support reasons
  `module_unsupported`, `tier`, `auto_flag_off` and `host_changed`. A status
  read can drop a cluster from Auto to Approve when its opt-in no longer
  holds.
- Errors from the monitor now carry the server's own message, such as the
  reason a slot move waits or was refused, instead of only the status code.

## [1.7.0] - 2026-11-30

### Added

- `get_cluster_nodes` returns `availabilityZone` and `shardId` for each node
  on Valkey 9.1 and later. On older versions `availabilityZone` is returned
  for nodes listed in the connection's zone map.
- `get_hot_shards`: the hot shards open on a cluster, each with its top
  slots, hot keys and a suggested slot rebalance (which slot ranges to move
  to which shards, and the projected load), or the reason no move is
  suggested. Read-only; nothing is moved.
- `get_hot_shards` returns `advice.hashTags` for each hot shard: the hash tag
  most of the sampled keys of a top slot share, and the slots holding at
  least `keyCountOutlierFactor` (20) times the median key count and at
  least 1000 keys. It needs no LFU policy.
- `get_anomalies`, `get_incident_timeline` and `get_hot_shards` name the
  cluster node an event or hot shard is about in `node`: its id, address,
  role, shard and zone when known, and `collected`, which is false when no
  connection of the monitor points at that node.
- `get_cluster_nodes` returns `collected` for each node, with the
  `connectionId` of the connection that collects it.
- `get_placement_status`: the slot placement mode of a cluster (Observe or
  Recommend), the reasons it can't take slot moves, such as a managed
  service or a server before Valkey 9.0, and each shard's CPU against the
  median shard. Read-only.
- `get_topology_disagreements`: where the nodes of a cluster disagree about
  slot owners, config epochs, failure flags or membership, with the number
  of views on each side, and one line per shard. Built for large clusters:
  lines that differ only in the node they are about are merged, node lists
  are capped at 25 and `coverage` says how many nodes answered. Returns the
  disputed shards and the totals of all of them; `shards: "all"` returns
  one line per shard. `fullCheck` carries the last check that set out to
  ask every node, when one was run from the Cluster page; the tool reads
  it and cannot start one.

### Changed

- `get_cluster_nodes` returns a `state` for each node: `failed` for a node
  flagged `fail`, `suspect` for one flagged `fail?` (PFAIL), `handshake` or
  `noaddr`, and `healthy` otherwise. A node its peers only suspect was
  reported as healthy before.

### Deprecated

- The `healthy` boolean on `get_cluster_nodes` nodes: use `state`. It is
  still returned and is now `true` only when `state` is `healthy`.

### Fixed

- `start_monitor` and `--autostart` with SQLite storage install
  `better-sqlite3` next to the monitor, which npx did not install on its own,
  and wait up to 90 seconds for a first start that downloads the monitor.
- `stop_monitor` recognises a monitor started this way, also in the MCP
  Docker image, where BusyBox `ps` could not read its command line.
- A monitor that can't be launched (for example `npx` missing from `PATH`)
  is reported as a failed start instead of crashing the MCP server.
- The Docker image moves to `node:26-alpine` with current Alpine patches and
  keeps `npx`, which `start_monitor` needs.

## [1.6.0] - 2026-11-10

### Added

- `--no-monitor-tools` flag: don't register `start_monitor` and
  `stop_monitor`.
- `BETTERDB_LOCAL_TOKEN`: token for a monitor started with `--autostart` or
  `start_monitor` when `BETTERDB_URL` is set to a different monitor.
- `BETTERDB_MCP_TELEMETRY`: turns off the MCP server's usage events without
  affecting a monitor it starts. Usage events are off if it or
  `BETTERDB_TELEMETRY` is off.
- `BETTERDB_MONITOR_<NAME>` variables are passed to the started monitor as
  `<NAME>`.

### Fixed

- The monitor started by `--autostart` or `start_monitor` no longer inherits
  `BETTERDB_URL`, `BETTERDB_TOKEN`, `BETTERDB_LOCAL_TOKEN`,
  `BETTERDB_INSTANCE_ID` or `BETTERDB_MCP_TELEMETRY`.
- A monitor started with `--autostart` or `start_monitor` gets
  `BETTERDB_TOKEN` and `BETTERDB_INSTANCE_ID` only when `BETTERDB_URL` is
  unset or points at it. `stop_monitor` switches back to the previous
  monitor, token and instance.
- `--autostart` and `start_monitor` work on native Windows with Node 20.12.2
  and later.
- Tool calls and their usage events go to the monitor the call started on,
  also when the session switches monitors during the call.
- `BETTERDB_TELEMETRY` now also turns telemetry off for `0`, `no` and `off`,
  not only `false`.

## [1.4.0] - 2026-07-28

### Added

- **5 AI observability tools** for AI components running on the connected
  instance and traces ingested via OpenTelemetry (#330):
  - `ai_list_instances` — superset discovery view of all AI component
    instances (semantic caches, agent caches, agent-memory stores, retrieval
    pipelines) with liveness and the latest stored metrics sample.
  - `ai_instance_history` — stored metrics time-series for one AI component
    instance (hits, misses, hit rate, cost saved, evictions, item count, index
    size, threshold) for spotting hit-rate degradation, growth, or drift.
  - `list_ai_traces` — list recent AI application traces (LLM calls, cache
    lookups, memory recalls, retrieval spans).
  - `get_ai_trace` — full span waterfall for one trace with timing, parent
    relationships, and attributes (model, cache hit/miss, similarity scores).
  - `correlate_ai_trace` — join a trace's cache/memory spans with live Valkey
    state (key existence, TTL, active threshold, index state) to explain
    unexpected cache misses or stale memory recalls.
- **3 analytics tools** over the persisted metrics and anomaly stores (#331):
  - `get_forecast` — capacity forecast for a metric (`opsPerSec`,
    `usedMemory`, `cpuTotal`, `memFragmentation`) with projected time to
    ceiling.
  - `get_latency_regressions` — sustained p99 latency regressions vs baseline
    from the anomaly event store; companion to `get_anomalies`.
  - `get_largest_keys` — largest keys by measured memory usage from key
    analytics snapshots; companion to `get_hot_keys`. Requires BetterDB Pro
    (`keyAnalytics`).
- **2 vector-search tools** for the Search module (valkey-search / RediSearch)
  (#332):
  - `get_vector_indexes` — per-index health: document count, memory usage,
    indexing failures, and percent indexed.
  - `get_inference_latency` — FT.SEARCH p50/p95/p99 per vector index plus SLA
    breach status. SLA fields require BetterDB Pro inference SLA monitoring.

### Changed

- `get_health` / instance health now surfaces **config-hazard advisories**,
  including the default-user-enabled + AOF silent data-loss hazard
  (valkey#3983), with a distinct "could not verify" state (#337).
- README "Available Tools" updated with the new AI Observability, Analytics,
  and Vector Search sections.
- `server.json` registry version synced to `1.4.0` (it had drifted at `1.2.0`
  through the 1.3.x line).

### Pro tier

`get_largest_keys` requires BetterDB Pro (`keyAnalytics`) and the SLA fields of
`get_inference_latency` require Pro inference SLA monitoring. On community-tier
deployments the underlying endpoints degrade gracefully — `sla` is reported as
`null` and Pro-only endpoints surface the tier error to the agent.

## [1.3.2] - 2026-07-15

### Changed

- Part of the MIT licensing / re-release sweep across all public packages:
  added the `license` field to `package.json`, README badge row (version,
  downloads, MIT license, types), and a "See it live in BetterDB Monitor"
  section. Patch bump only — no tool changes.

## [1.3.1] - 2026-07-09

### Fixed

- Report the package version from package metadata instead of a hardcoded
  string (#222).
- Pass the `section` parameter through to the INFO endpoint so `get_info`
  section filtering works (#280).

## [1.3.0] - 2026-06-26

### Added

- **5 agent-memory read tools** for agent-memory stores discovered on an
  instance (#272):
  - `memory_stores` — list stores on an instance (name, capabilities, stats
    key).
  - `memory_list` — list memories in a store, newest first, with optional
    scope and tag filters.
  - `memory_get` — fetch a single memory by ID.
  - `memory_stats` — item count, eviction count, and live config for a store.
  - `memory_recall` — recall memories by a caller-supplied precomputed query
    vector.
- **4 agent-memory forget-proposal tools** (advisory — no deletions until
  approved) (#275):
  - `memory_forget` — propose forgetting memories by id or scope/tags; creates
    a pending proposal a human must approve.
  - `memory_list_pending_forgets` — list pending forget proposals on an
    instance.
  - `memory_approve_forget` — approve a pending proposal, applying the deletion
    against the live store.
  - `memory_reject_forget` — reject a pending proposal without deleting
    anything.

## [1.2.0] - 2026-05-04

### Added

- **5 cache-intelligence approval tools** wrapping the existing approval HTTP
  endpoints with `actor_source='mcp'` baked in:
  - `cache_list_pending_proposals` — list pending proposals on the active
    instance, optionally filtered by `cache_name`.
  - `cache_get_proposal` — fetch a single proposal by id including its audit
    trail.
  - `cache_approve_proposal` — synchronously approve and apply.
  - `cache_reject_proposal` — reject with optional reason.
  - `cache_edit_and_approve_proposal` — edit `new_threshold` or
    `new_ttl_seconds` and approve in one call. Invalidate proposals are not
    editable.
- README "Cache Intelligence Tools" section documenting all 14 cache tools
  (6 read-only + 3 propose + 5 approval) with two example prompts.

### Changed

- `server.json` registry version synced to `1.2.0`.

### Pro tier

The 14 cache-intelligence tools require BetterDB's Pro tier
(`Feature.CACHE_INTELLIGENCE`). On community-tier deployments the underlying
HTTP endpoints return 402 and the MCP tools surface that error to the agent;
no MCP-side gate is required.
