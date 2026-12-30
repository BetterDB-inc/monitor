---
title: Prometheus Metrics
nav_order: 3
---

# Prometheus Metrics Reference

Complete reference for all metrics exposed by BetterDB Monitor at the `/api/prometheus/metrics` endpoint.

## Table of Contents

- [Overview](#overview)
- [Export Profiles](#export-profiles)
- [Cardinality Contract](#cardinality-contract)
- [Metrics Categories](#metrics-categories)
  - [ACL Audit Metrics](#acl-audit-metrics)
  - [Client Analytics Metrics](#client-analytics-metrics)
  - [Slowlog Metrics](#slowlog-metrics)
  - [COMMANDLOG Metrics](#commandlog-metrics-valkey-81)
  - [Lost Log Entries](#lost-log-entries)
  - [Vector Index Metrics](#vector-index-metrics)
  - [Commandstats Metrics](#commandstats-metrics)
  - [KV Cache Metrics](#kv-cache-metrics)
  - [Inference Latency Metrics](#inference-latency-metrics)
  - [Server Info Metrics](#server-info-metrics)
  - [Memory Metrics](#memory-metrics)
  - [Stats Metrics](#stats-metrics)
  - [CPU Metrics](#cpu-metrics)
  - [Replication Metrics](#replication-metrics)
  - [Keyspace Metrics](#keyspace-metrics)
  - [Key Size Metrics](#key-size-metrics)
  - [Persistence Metrics](#persistence-metrics)
  - [Cluster Metrics](#cluster-metrics)
  - [Anomaly Detection Metrics](#anomaly-detection-metrics)
  - [Metric Forecasting Metrics](#metric-forecasting-metrics)
  - [Internal Metrics](#internal-metrics)
  - [Node.js Process Metrics](#nodejs-process-metrics)
- [Scrape Configuration](#scrape-configuration)
- [Useful PromQL Queries](#useful-promql-queries)
- [Alertmanager Rules](#alertmanager-rules)

## Overview

BetterDB Monitor exposes Prometheus-compatible metrics at:

```
GET /api/prometheus/metrics
Content-Type: text/plain; version=0.0.4; charset=utf-8
```

All custom metrics are prefixed with `betterdb_`. Standard Node.js process metrics from `prom-client` are also included with the same prefix.

Sentinel connections are not polled for INFO series (the keyspace and INFO pollers skip them), so a Sentinel seed has no `betterdb_*` series of its own in the scrape. The data nodes it auto-registers are exported like any other connection. See [Sentinel auto-registration](sentinel-auto-registration.md).

**Scrape Interval**: Recommended 15s
**Metrics Update**: `INFO`-based metrics are refreshed by a background poller every `PROMETHEUS_POLL_INTERVAL_MS` (a scrape older than that triggers one bounded refresh); ACL audit and client analytics gauges are served from in-memory values maintained by their own collectors, never computed during a scrape

## Export Profiles

`METRICS_EXPORT_PROFILE` controls how much of the metric surface below is exported:

- `full` (default) — every metric in this reference is exported.
- `vitals` — a fixed set of series per connection: no per-db, per-slot, or pattern-labelled series. Cardinality stays flat regardless of key count, database count, or cluster size.

Both the scrape endpoint (`/api/prometheus/metrics`) and the OTLP mirror honour the profile — whichever families `vitals` allows are what both exporters emit.

`vitals` only reduces what is exported: storage-backed collectors (ACL, client, slowlog/commandlog patterns, commandstats) and per-db series are still collected on each scrape, so it lowers series count, not scrape cost.

| Connection type    | Series per connection (`vitals`) |
| ------------------ | -------------------------------- |
| Standalone primary | 33                               |
| Standalone replica | 34                               |
| Cluster primary    | 39                               |
| Cluster replica    | 40                               |

These counts assume the instance reports every `INFO` section. A managed provider that withholds `# Keyspace` or `# Persistence` yields that many series minus the withheld families — the gauges are omitted rather than reported as `0`, so a stripped section never reads as an emptied keyspace or a failed background save. The replication gauges follow the reported role: `betterdb_connected_slaves` for a primary, `betterdb_master_link_up` and `betterdb_master_last_io_seconds_ago` for a replica, and none of the three when the role is missing or unrecognised.

BetterDB's own Node.js process metrics (`betterdb_process_*`, `betterdb_nodejs_*`) are added once per BetterDB instance in both profiles.

`vitals` exports these families:

- Server: `betterdb_uptime_in_seconds`, `betterdb_instance_info`
- Clients: `betterdb_connected_clients`, `betterdb_blocked_clients`, `betterdb_tracking_clients`
- Memory: `betterdb_memory_used_bytes`, `betterdb_memory_used_rss_bytes`, `betterdb_memory_used_peak_bytes`, `betterdb_memory_max_bytes`, `betterdb_memory_fragmentation_ratio`, `betterdb_memory_fragmentation_bytes`
- Stats: `betterdb_connections_received_total`, `betterdb_commands_processed_total`, `betterdb_instantaneous_ops_per_sec`, `betterdb_instantaneous_input_kbps`, `betterdb_instantaneous_output_kbps`, `betterdb_keyspace_hits_total`, `betterdb_keyspace_misses_total`, `betterdb_evicted_keys_total`, `betterdb_expired_keys_total`
- CPU: `betterdb_cpu_sys_seconds_total`, `betterdb_cpu_user_seconds_total`
- Keyspace totals: `betterdb_keyspace_keys`, `betterdb_keyspace_keys_expiring`
- Persistence: `betterdb_rdb_changes_since_last_save`, `betterdb_rdb_last_save_timestamp_seconds`, `betterdb_rdb_last_bgsave_ok`, `betterdb_aof_enabled`, `betterdb_aof_last_bgrewrite_ok`
- Replication: `betterdb_connected_slaves`, `betterdb_replication_offset`, `betterdb_master_link_up`, `betterdb_master_last_io_seconds_ago`
- Cluster health: `betterdb_cluster_enabled`, `betterdb_cluster_known_nodes`, `betterdb_cluster_size`, `betterdb_cluster_slots_assigned`, `betterdb_cluster_slots_ok`, `betterdb_cluster_slots_fail`, `betterdb_cluster_slots_pfail`
- `betterdb_poll_stale`

See [Configuration Reference](configuration.md#prometheus-metrics) for the `METRICS_EXPORT_PROFILE` and `METRICS_SLOT_STATS_TOP_N` env vars.

## Cardinality Contract

This section states how many series a scrape can hold, so you can size Prometheus before you add connections. Every series except the Node.js process metrics and the connection-less anomaly series carries a `connection` label. The total is therefore a fixed instance overhead plus a budget per connection.

```
total = P + A + Σ over connections (F + V)
```

- `P`: process metrics, paid once per BetterDB instance.
- `A`: the anomaly baseline buffers, paid once per instance under `full`, plus 9 anomaly summary series per user-added connection that anomaly detection polls and up to 61 for each connection with anomalies in the last hour.
- `F`: the fixed series for the connection's type and profile.
- `V`: the variable series. Under `vitals` this is always 0.

The OTLP mirror exports the same series as the scrape, so the same budget applies to both. A connection-less anomaly series has no `connection` attribute in OTLP, just as it has no `connection` label once Prometheus ingests it; the `semconv` export sends those points under the monitor's own resource rather than a node's.

### Instance overhead

| Source                                                              | Series                                                                        | Profile |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------- |
| Node.js process metrics (`betterdb_process_*`, `betterdb_nodejs_*`) | about 55 on Node 22. The count shifts slightly with heap spaces and GC kinds. | both    |
| Anomaly baseline buffers                                            | up to 120, while anomaly detection runs                                       | `full`  |
| Anomaly summary                                                     | 9 per polled user-added connection, plus up to 61 per connection (user-added or auto-registered) with anomalies in the last hour, plus up to 61 for connection-less events | `full`  |

The buffer gauges are published once per instance: the default connection's baselines under its label while anomaly detection polls it, and no buffer series otherwise. They are removed from the old label when the default connection changes. The anomaly summary gauges are published per connection, under each connection's own label. A connection is published while it has an anomaly or correlated group in the last hour, even if it has since gone down, so its unresolved anomalies stay visible during an outage. A user-added connection that anomaly detection polls successfully is also published when quiet, with its three severity gauges at 0, so it reads 0 rather than no data. Auto-registered cluster and Sentinel nodes are not, to keep large clusters cheap. So a quiet node has no series, and neither does a quiet connection that is disconnected or whose polls fail; one with an anomaly or group in the window keeps its series until that ages out, whatever its state. Retired and deleted connections never have series: theirs are removed when the connection goes, and are not published again. The metric-type and pattern gauges exist only while a connection has an anomaly or correlated group of that kind in the last hour, and are removed once it ages out. Connections that share a `host:port` share one set of series, which counts the anomalies and groups of both. Events that belong to no connection are exported with an empty `connection` value. Prometheus drops a label with an empty value at ingestion, so these series are stored without a `connection` label at all: select them with `{connection=""}`, which matches a missing label, and a `sum by (connection)` groups them under an empty value. Their bounds:

| Gauges                                                                                                      | Label               | Bound         | Series |
| ----------------------------------------------------------------------------------------------------------- | ------------------- | ------------- | ------ |
| `betterdb_anomaly_events_current`, `betterdb_anomaly_by_severity`, `betterdb_correlated_groups_by_severity` | severity            | 3 values each | 9      |
| `betterdb_anomaly_by_metric`                                                                                | metric type         | 40            | 40     |
| `betterdb_correlated_groups_by_pattern`                                                                     | correlation pattern | 12            | 12     |
| the three `betterdb_anomaly_buffer_*` gauges                                                                | metric type         | 40 each       | 120    |

Total: up to 120 once, plus 9 per polled user-added connection, plus up to 9 + 40 + 12 = 61 per connection with anomalies in the last hour (52 for a user-added one, whose 9 are already counted). A connection whose anomalies aged out goes back to 9, or to 0 for an auto-registered node.

### Fixed series per connection (`F`)

| Connection type    | `vitals` | `full` |
| ------------------ | -------- | ------ |
| Standalone primary | 33       | 80     |
| Standalone replica | 34       | 81     |
| Cluster primary    | 39       | 87     |
| Cluster replica    | 40       | 88     |

The `vitals` column is the budget from [Export Profiles](#export-profiles).

The `full` column starts from the INFO-derived series: the `vitals` families plus `betterdb_pubsub_channels`, `betterdb_pubsub_patterns` and the seven counters `betterdb_rejected_connections_total`, `betterdb_sync_full_total`, `betterdb_sync_partial_ok_total`, `betterdb_sync_partial_err_total`, `betterdb_net_input_bytes_total`, `betterdb_net_output_bytes_total` and `betterdb_error_replies_total` (the last one only on Redis 6.2+ / Valkey). That gives 42, 43, 48 and 49 series. Each family below then adds its series once its collector has data. The `full` column is the ceiling with every one of them present:

| Family                                                                                   | Series | Present when                                                                                    |
| ---------------------------------------------------------------------------------------- | ------ | ----------------------------------------------------------------------------------------------- |
| `betterdb_acl_denied`                                                                    | 1      | the audit poller has completed an ACL LOG poll for the connection                               |
| `betterdb_client_connections_current`, `betterdb_client_connections_peak`                | 2      | the client analytics aggregator has run for the connection (within one aggregator run, 15 seconds, of startup) |
| `betterdb_slowlog_length`, `betterdb_slowlog_last_id`                                    | 2      | the slowlog is readable                                                                         |
| `betterdb_commandlog_large_request`, `betterdb_commandlog_large_reply`                   | 2      | the server supports COMMANDLOG (Valkey 8.1+)                                                    |
| `betterdb_cluster_stats_messages_crc_mismatch`                                           | 1      | cluster mode, when the server reports it                                                        |
| `betterdb_cve_findings` (4 severities), `betterdb_cve_kev`, `betterdb_cve_dataset_stale` | 6      | a CVE scan has run for the connection                                                           |
| `betterdb_polls_total`                                                                   | 1      | always                                                                                          |
| `betterdb_poll_duration_seconds`                                                         | 24     | 2 services (`audit`, `client-analytics`) × 12 series each (9 buckets, `+Inf`, `_sum`, `_count`) |

Under `vitals`, none of these families are exported, and neither are the counters or the histogram.

### Variable series per connection (`V`, `full` only)

A family marked **removed** tracks only its current label values: a value that disappears loses its series. A family marked **zeroed** instead holds a series at `0` for every value it has seen since BetterDB started. A zeroed family therefore grows until one of these happens:

- the process restarts
- the connection is removed
- the connection goes stale (see [Internal Metrics](#internal-metrics))

| Family                                                                                       | Series       | What bounds it                                                                                                                                                                | Stale values |
| -------------------------------------------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| `betterdb_db_keys`, `betterdb_db_keys_expiring`, `betterdb_db_avg_ttl_seconds`               | 3 × D        | D is the number of databases that have held keys. It cannot exceed the server's `databases` setting (default 16). In cluster mode this is normally just `db0`.                | zeroed       |
| `betterdb_cluster_slot_keys`, `_expires`, `_reads_total`, `_writes_total`                    | 4 × N        | N is `METRICS_SLOT_STATS_TOP_N` (default 100, maximum 16384). Only cluster connections on Valkey 8.0+ emit these.                                                             | removed      |
| `betterdb_cluster_shard_cpu_usec_per_second`, `_network_bytes_in_per_second`, `_network_bytes_out_per_second`, `_cpu_share`, `_network_share`, `_slots` | 6 × P | P is the number of slot-owning primaries. Only cluster connections with `cluster-slot-stats-enabled yes` on every node emit these. | removed      |
| `betterdb_commandstats_calls_total`, `betterdb_commandstats_latency_us`                      | 2 × C        | C is the number of commands with at least one call. The command table (with any module commands) caps it; typically a few dozen.                                              | removed      |
| `betterdb_repl_output_buffer_ratio`                                                          | R            | R is the number of connected replicas.                                                                                                                                        | removed      |
| `betterdb_vector_index_docs`, `_memory_bytes`, `_indexing_failures`, `_percent_indexed`      | 4 × I        | I is the number of search indexes.                                                                                                                                            | removed      |
| `betterdb_inference_bucket_p50_us`, `_p95_us`, `_p99_us`, `betterdb_inference_unhealthy`     | 4 × (2 + I′) | One `read` bucket, one `write` bucket, and one `FT.SEARCH:<index>` bucket for each of the I′ indexes that appear in the slowlog or COMMANDLOG window.                         | removed      |
| `betterdb_inference_sla_breach`                                                              | ≤ I          | One per index with an SLA configured.                                                                                                                                         | removed      |
| `betterdb_replication_gap_bytes`, `_seconds_behind`, `_divergence_level`                     | 3 × N × R    | N is the number of primaries checked for the connection (1 for a standalone connection, every primary for a cluster or Sentinel connection) and R the replicas each one reports. All three are absent until a divergence window has closed for that replica; while a replica has stopped acknowledging, `_gap_bytes` follows its live gap and `_seconds_behind` is absent. A fan-out primary that cannot be read, or every fan-out primary when the topology cannot be read, loses its series until the next good read. | removed      |
| `betterdb_replication_write_rate_bytes_per_second`, `_backlog_coverage_seconds`              | 2 × N        | One per checked primary. Absent while the write rate (or the backlog size) is unknown, and on a node that reports a replica role.                                             | removed      |
| `betterdb_connections_received_per_second`, `betterdb_connection_churn_per_op`, `betterdb_retry_amplification_state` | 3 × N | One per checked primary. A node that turns into a replica, or a fan-out node that cannot be read, loses these series.                                          | removed      |
| `betterdb_anomaly_fanout_primaries`                                                          | 5            | One per `state` (`checked`, `unreachable`, `auth_failed`, `skipped`, `not_dialed`) on a cluster or Sentinel connection; absent on a standalone connection, and withdrawn once no poll has refreshed it for 3 poll intervals (at least 30 seconds), on the next poll, summary update or API read. | removed      |
| `betterdb_anomaly_fanout_sweep_seconds`                                                      | ≤ 1          | One per cluster or Sentinel connection while its fan-out reads primaries; absent otherwise. | removed      |
| `betterdb_anomaly_fanout_gap`                                                                | ≤ 1          | One `reason` series, set to `1`, while the fan-out of a cluster or Sentinel connection dials no primary; absent while it reads its primaries and whenever `betterdb_anomaly_fanout_primaries` is absent. | removed      |
| `betterdb_incident_active`                                                                   | ≤ 3 × (P + 1) | P sequence patterns plus `none`, × 3 open statuses. Kept while the connection is stale.                                                                                                                         | removed      |
| `betterdb_metric_forecast_time_to_limit_seconds`                                             | ≤ 4          | The four forecast metric kinds.                                                                                                                                               | removed      |
| `betterdb_key_pattern_memory_bytes`, `_avg_memory_bytes`, `_max_memory_bytes`, `betterdb_key_pattern_keys` | 4 × P        | P is `METRICS_KEY_PATTERNS_TOP_N` (default 100, `0` disables): the top `(pattern, db)` series by total memory from the latest key analytics run (a pattern in several logical databases is several series, each carrying a `db` label). Pro connections only.                       | removed      |
| `betterdb_key_memory_bytes`, `betterdb_key_cardinality`                                      | 2 × K        | K is `METRICS_KEY_DETAILS_TOP_N` (default 10, maximum 50, `0` disables): the top tracked keys by memory, each a `(key, type, db)` series. Key names become label values. Pro connections only.                  | removed      |
| `betterdb_keysize_bucket_keys`                                                               | D × T × B    | One series per populated database (D) × data type (T, ≤ 6) × log2 bucket (B, ≤ 64) from `INFO keysizes`. Only on Redis 8.0+ (no Valkey version emits it).                      | removed      |
| `betterdb_acl_denied_by_reason`                                                              | ≤ 4          | The ACL LOG reasons: `auth`, `command`, `key`, `channel`.                                                                                                                     | zeroed       |
| `betterdb_acl_denied_by_user`                                                                | U            | Distinct usernames seen in ACL audit data since BetterDB started.                                                                                                             | zeroed       |
| `betterdb_client_connections_by_name`, `betterdb_client_connections_by_user`                 | K + L        | Distinct client names (K) and users (L) that have been inside the client analytics window (`CLIENT_ANALYTICS_WINDOW_MS`, default 24 hours) at any point since BetterDB started.| zeroed       |
| `betterdb_slowlog_pattern_count`, `_avg_duration_us`, `_percentage`                          | 3 × S        | S is the number of distinct command/key patterns seen since start. Each poll reads the latest 128 slowlog entries, so one poll adds at most 128.                              | zeroed       |
| `betterdb_commandlog_large_request_by_pattern`, `betterdb_commandlog_large_reply_by_pattern` | Q + Q′       | Q and Q′ are the distinct large-request and large-reply patterns seen since start. Each poll reads the latest 128 entries of each type, so one poll adds at most 128 to each. | zeroed       |
| `betterdb_log_capture_lost_entries_total` | ≤ 4 | One per log the pollers have read: `slowlog`, plus `commandlog-slow`, `commandlog-large-request` and `commandlog-large-reply` on Valkey 8.1+. | removed |
| `betterdb_kv_cache_hit_rate` | E × M | E is the number of enabled LMCache engines and M the models each reports a hit rate for in the last 15 minutes. | removed |
| `betterdb_kv_cache_chunks`, `betterdb_kv_cache_bytes` | 2 × M | M is the number of models found in the sampled LMCache keys. | removed |
| `betterdb_anomaly_events_total` (counter)                                                    | ≤ 240        | 3 severities × 40 metric types × 2 anomaly types.                                                                                                                             | counter      |
| `betterdb_correlated_groups_total` (counter)                                                 | ≤ 36         | 12 correlation patterns × 3 severities.                                                                                                                                       | counter      |

Patterns are fingerprinted before they become label values. Each key segment is split on `:` or `/`. A segment that is numeric, a UUID, an alphanumeric token of 20 or more characters, or a hex string of 6 or more characters becomes `*`. So `user:1234:profile` and `user:9876:profile` share the pattern `GET user:*:profile`.

### Worst cases

- **Full slot coverage.** With `METRICS_SLOT_STATS_TOP_N=16384` and `cluster-slot-stats-enabled yes`, one cluster connection exports 65,536 slot series. At the default of 100 it exports at most 100 with slot stats off (key counts only) and 800 with them on (the top 100 by keys plus the top 100 by CPU, 4 series each).
- **Pattern churn.** Fingerprinting does not catch short, non-hex dynamic segments such as `session:ab12x` or `user:alice`. Each distinct key then becomes its own pattern. A workload like this can add up to 128 new slowlog patterns per poll. On servers with COMMANDLOG (Valkey 8.1+) it can also add up to 128 new large-request and 128 new large-reply patterns per poll. Because the pattern families are zeroed rather than removed, over the process lifetime they are bounded only by the number of distinct patterns each source has produced since BetterDB started. The client-name and ACL-username families behave the same way when names are generated per session.
- **Many databases.** A standalone server that uses all 16 databases adds 48 per-db series.
- **Keysize buckets.** `betterdb_keysize_bucket_keys` has no top-N knob: it is bounded only by the server (populated databases × data types × log2 buckets, up to D × T × B ≈ 6,144 series for a 16-database Redis 8 connection using every type and bucket; a single-db instance typically emits a few dozen). The only mitigations are `METRICS_EXPORT_PROFILE=vitals` or `metric_relabel_configs`.

If a worst case applies, use one of these:

- Switch to `METRICS_EXPORT_PROFILE=vitals`, which drops every variable family.
- Lower `METRICS_SLOT_STATS_TOP_N`.
- Lower `METRICS_KEY_PATTERNS_TOP_N` or `METRICS_KEY_DETAILS_TOP_N` (either can be `0` to drop its family; per-key is the riskier one since key names become label values).
- Drop the pattern families with `metric_relabel_configs`.

### Worked example

This example uses `full` with 5 standalone primaries and 2 cluster primaries, assuming each connection has:

- 2 populated databases for a standalone primary, or `db0` only for a cluster primary
- default `METRICS_SLOT_STATS_TOP_N` (100) and `cluster-slot-stats-enabled no` (the Valkey default), so key counts only
- 40 active commands
- no search indexes
- 20 slowlog patterns
- 10 large-request and 10 large-reply patterns
- 5 client names, 2 client users and 1 denied ACL user
- all 4 ACL reasons
- 4 forecasts
- no anomaly events
- no linked LMCache engines, so no KV-cache series

| Term                | Standalone primary | Cluster primary |
| ------------------- | ------------------ | --------------- |
| `F`                 | 80                 | 87              |
| Per-db              | 6                  | 3               |
| Slot stats          | 0                  | 100             |
| Commandstats        | 80                 | 80              |
| Inference latency   | 8                  | 8               |
| Forecast            | 4                  | 4               |
| Slowlog patterns    | 60                 | 60              |
| COMMANDLOG patterns | 20                 | 20              |
| Lost log entries    | 4                  | 4               |
| Client name/user    | 7                  | 7               |
| ACL reason/user     | 5                  | 5               |
| **Per connection**  | **274**            | **378**         |

The total with `full` is 55 + 5 × 274 + 2 × 378 = **2,181 series**. Add up to 120 more while anomaly detection runs, plus 9 per polled user-added connection (63 for this fleet, if all 7 are user-added) and up to 61 more for each connection with anomalies in the last hour. Anomaly detection also exports up to 5 node signal series per checked primary (connects per second, churn per op, retry state, write rate and backlog coverage; 35 for this fleet when every connection checks only the node it reads, plus 5 for each other primary a cluster or Sentinel connection checks), 3 more for each replica those primaries report, 5 `betterdb_anomaly_fanout_primaries` series and up to 1 `betterdb_anomaly_fanout_gap` or `betterdb_anomaly_fanout_sweep_seconds` series per cluster or Sentinel connection, and `betterdb_incident_active` series while incidents are open. `betterdb_retry_amplification_state` is set on every poll, even with no anomaly events.

The same fleet under `vitals` exports 55 + 5 × 33 + 2 × 39 = **298 series**, and that number does not change with key count, database count, pattern churn or cluster size.

On Pro deployments with key analytics running, add the [Key Size Metrics](#key-size-metrics) families per owning connection: up to 4 × `METRICS_KEY_PATTERNS_TOP_N` + 2 × `METRICS_KEY_DETAILS_TOP_N` series (420 at the defaults — more than the example's entire standalone per-connection budget), plus the keysize bucket series on Redis 8.0+ (see Worst cases above). All three families are dropped under `vitals`.

The OTLP export in `semconv` mode (see [OpenTelemetry export modes](opentelemetry.md#export-modes)) carries the same series under different names, split into one resource per node, minus `betterdb_keyspace_keys`, `betterdb_keyspace_keys_expiring` and `betterdb_poll_duration_seconds`. The counts above are therefore upper bounds for it too.

## Metrics Categories

### ACL Audit Metrics

Track ACL denied events captured from the monitored Valkey/Redis instance.

| Metric                          | Type  | Labels     | Description                                               | Example |
| ------------------------------- | ----- | ---------- | --------------------------------------------------------- | ------- |
| `betterdb_acl_denied`           | gauge | -          | Total ACL denied events captured                          | `42`    |
| `betterdb_acl_denied_by_reason` | gauge | `reason`   | ACL denied events by reason (auth, command, key, channel) | `15`    |
| `betterdb_acl_denied_by_user`   | gauge | `username` | ACL denied events by username                             | `8`     |

These are all-time totals over the stored ACL audit data. They are computed by the audit poller (every `AUDIT_POLL_INTERVAL_MS`, default 60s) after a poll that saves new ACL entries, and at least every 10 minutes otherwise so entries removed by the retention sweep stop being counted, and held in memory; a scrape reads that cached value and never queries the audit table. The values therefore move at most once per audit poll, not once per scrape.

**Cardinality Warning**: `betterdb_acl_denied_by_user` cardinality scales with number of unique usernames experiencing failures.

### Client Analytics Metrics

Monitor client connection patterns and trends.

| Metric                                | Type  | Labels        | Description                                      | Example |
| ------------------------------------- | ----- | ------------- | ------------------------------------------------ | ------- |
| `betterdb_client_connections_current` | gauge | -             | Current number of client connections             | `127`   |
| `betterdb_client_connections_peak`    | gauge | -             | Peak connections within the rollup retention (default 90 days) | `256`   |
| `betterdb_client_connections_by_name` | gauge | `client_name` | Current connections by client name               | `12`    |
| `betterdb_client_connections_by_user` | gauge | `user`        | Current connections by ACL user                  | `25`    |
| `betterdb_connected_clients`          | gauge | -             | Number of client connections (from INFO clients) | `127`   |
| `betterdb_blocked_clients`            | gauge | -             | Clients blocked on BLPOP, BRPOP, etc             | `2`     |
| `betterdb_tracking_clients`           | gauge | -             | Clients being tracked for client-side caching    | `5`     |

The `betterdb_client_connections_*` gauges come from a background aggregator that folds client snapshots into 5-minute rollups every 15 seconds and keeps the latest stats per connection in memory. A scrape reads that value and performs no client analytics storage I/O. `betterdb_client_connections_current`, `_by_name` and `_by_user` reflect the newest snapshot batch. `betterdb_client_connections_peak` is the headline peak over the whole rollup retention (`CLIENT_ANALYTICS_ROLLUP_RETENTION_DAYS`, default 90 days), read from each 5-minute rollup's stored peak rather than from raw snapshots, so it stays cheap however long the retention is. The unique name, user and IP counts, the average connection age and the per-name and per-user figures in `GET /client-analytics/stats` cover the last `CLIENT_ANALYTICS_WINDOW_MS` (default 24 hours) instead of all stored history: computing them over all history has to scan every stored snapshot on each refresh, which on large `client_snapshots` tables made scrapes time out. With a window, the cost grows with the window, not the table. These series are absent for a connection until the aggregator's first run for it (within one aggregator run, 15 seconds, of startup); a window that holds no snapshots reports 0. After downtime the aggregator jumps over the gap with one indexed lookup and folds the newest snapshots in its first run, so the series reflect the newest snapshots within one run instead of reading 0 while it catches up. If CLIENT LIST becomes unavailable for a connection, no new snapshots are folded, but the window keeps advancing (so the counts fall to 0 once it holds no snapshots) and old rollups are still pruned.

**Cardinality Warning**: Label-based metrics scale with unique client names and usernames.

### Slowlog Metrics

Analyze slow query patterns aggregated from SLOWLOG data.

| Metric                                     | Type  | Labels    | Description                                  | Example   |
| ------------------------------------------ | ----- | --------- | -------------------------------------------- | --------- |
| `betterdb_slowlog_length`                  | gauge | -         | Current slowlog length                       | `128`     |
| `betterdb_slowlog_last_id`                 | gauge | -         | ID of last slowlog entry                     | `12345`   |
| `betterdb_slowlog_pattern_count`           | gauge | `pattern` | Number of slow queries per pattern           | `24`      |
| `betterdb_slowlog_pattern_avg_duration_us` | gauge | `pattern` | Average duration in microseconds per pattern | `1250000` |
| `betterdb_slowlog_pattern_percentage`      | gauge | `pattern` | Percentage of slow queries per pattern       | `18.75`   |

**Pattern Examples**: `GET *`, `HGETALL *`, `SCAN *`

### COMMANDLOG Metrics (Valkey 8.1+)

Valkey-specific metrics for tracking large request/reply commands.

| Metric                                         | Type  | Labels    | Description                            | Example |
| ---------------------------------------------- | ----- | --------- | -------------------------------------- | ------- |
| `betterdb_commandlog_large_request`            | gauge | -         | Total large request entries            | `15`    |
| `betterdb_commandlog_large_reply`              | gauge | -         | Total large reply entries              | `8`     |
| `betterdb_commandlog_large_request_by_pattern` | gauge | `pattern` | Large request count by command pattern | `5`     |
| `betterdb_commandlog_large_reply_by_pattern`   | gauge | `pattern` | Large reply count by command pattern   | `3`     |

**Availability**: Only populated when connected to Valkey 8.1+. Returns no data for Redis or older Valkey versions.

### Lost Log Entries

The server keeps only the newest `slowlog-max-len` / `commandlog-*-max-len` entries, and BetterDB reads the newest 128 of each log every 30 seconds. When that does not reach back to the last entry it read, the same poll reads up to 1,024 entries. Entry ids are a per-process counter that `SLOWLOG RESET` and `COMMANDLOG RESET` do not restart, so when the oldest id of a poll is more than one above the newest id of the poll before it, the ids in between were logged and never read by BetterDB. That happens in two ways:

- the server dropped them: more entries were logged between two polls than the log's max-len holds, or the log was reset
- BetterDB did not read them: more than 1,024 entries were logged between two polls, or the read that goes back past the newest 128 failed

Unlike the warning on the Slow Log page, this metric also counts entries that a log reset cleared before they were read. On Valkey 8.1+ `slowlog` and `commandlog-slow` are the same log, so do not add them up.

| Metric                                    | Type  | Labels | Description                                                                                                                  | Example |
| ----------------------------------------- | ----- | ------ | ---------------------------------------------------------------------------------------------------------------------------- | ------- |
| `betterdb_log_capture_lost_entries_total` | gauge | `log`  | Entries BetterDB never read, evicted or reset on the server or not read back by a poll, since BetterDB started               | `72`    |

**Labels**: `log` is `slowlog`, `commandlog-slow`, `commandlog-large-request` or `commandlog-large-reply`.

The value only grows while BetterDB runs and starts again at `0` when BetterDB restarts or the connection is removed and added back, so read it with `increase()`. It is kept in memory and exported as a gauge, like the INFO-derived `_total` families, so its series are removed with the connection and while the connection is stale. A series appears at `0` after the first completed poll of that log.

Not counted, because the previous id is not one this process read from the same server process:

- every poll after BetterDB starts, up to and including the first one that returns an entry (whatever was logged while it was down)
- a server restart, seen as a changed `run_id`, or as ids starting over when `INFO` is refused
- a log that was empty with nothing stored for it at the poll before

Each log is counted on its own. A non-zero increase means the stored history of the log named by the `log` label is incomplete for that window, and so are the pattern metrics and analysis built from that log; the other logs are not affected. Raising that log's max-len (`slowlog-max-len`, or the matching `commandlog-*-max-len`) helps only up to the 128 entries one poll reads. Beyond that, raise its logging threshold (`slowlog-log-slower-than`, or the matching `commandlog-*` threshold) so fewer commands are logged.

### Vector Index Metrics

Per-index health metrics for vector search indexes, populated by `VectorSearchService` every 30 s. Gauges are emitted once per `(connection, index)` pair, and stale labels are automatically removed when an index is dropped between polls.

| Metric                                    | Type  | Labels  | Description                                            | Example    |
| ----------------------------------------- | ----- | ------- | ------------------------------------------------------ | ---------- |
| `betterdb_vector_index_docs`              | gauge | `index` | Current document count for a vector index              | `30000`    |
| `betterdb_vector_index_memory_bytes`      | gauge | `index` | Current memory usage for a vector index, in bytes      | `62914560` |
| `betterdb_vector_index_indexing_failures` | gauge | `index` | Cumulative `hash_indexing_failures` for a vector index | `0`        |
| `betterdb_vector_index_percent_indexed`   | gauge | `index` | Percent of documents indexed (0–100)                   | `100`      |

**Availability**: Only populated when connected to an instance with the Search module loaded (RediSearch or [`valkey-search`](https://github.com/valkey-io/valkey-search)). Returns no data otherwise. See [Vector / AI](vector-ai/README.md) for the feature overview and the REST endpoints that back the monitor UI.

**Cardinality Warning**: Label cardinality scales with the number of indexes per connection. Typical deployments have single-digit index counts; if you run hundreds of indexes per instance, monitor scrape size accordingly.

### Commandstats Metrics

Per-command execution counts and latency sourced from `INFO commandstats`, populated by `CommandstatsPollerService` every 60 s. Gauges are emitted once per `(connection, command)` pair, and stale labels are automatically removed when a command disappears between polls (e.g., after `CONFIG RESETSTAT`).

| Metric                              | Type  | Labels    | Description                                                                              | Example |
| ----------------------------------- | ----- | --------- | ---------------------------------------------------------------------------------------- | ------- |
| `betterdb_commandstats_calls_total` | gauge | `command` | Cumulative number of times a command has been executed (`calls` from INFO commandstats)  | `1523`  |
| `betterdb_commandstats_latency_us`  | gauge | `command` | Rolling average command latency in microseconds (`usec_per_call` from INFO commandstats) | `29700` |

`calls_total` is published as a gauge (not a counter) because the source value is the absolute cumulative count reported by the server, not an increment computed in-process. This makes `rate()` queries behave correctly across both incremental polls and `CONFIG RESETSTAT`-driven counter resets, without needing Prometheus-side counter-reset detection.

**Cardinality Warning**: Label cardinality scales with the number of distinct commands executed per connection. A typical Valkey workload exposes a few dozen; modules like RediSearch add another handful. If your workload uses a very large module surface, monitor scrape size accordingly.

### Inference Latency Metrics

Percentile latency for inference-shaped buckets, sourced from per-entry duration tables (`command_log_entries` on Valkey 8.1+, `slowlog_entries` elsewhere). Buckets are `FT.SEARCH:<index-name>` per configured index, plus aggregate `read` (GET/MGET) and `write` (SET/HSET family). Populated by the `InferenceLatencyService` evaluation loop; stale labels are removed when a bucket disappears.

| Metric                             | Type  | Labels   | Description                                                                           | Example |
| ---------------------------------- | ----- | -------- | ------------------------------------------------------------------------------------- | ------- |
| `betterdb_inference_bucket_p50_us` | gauge | `bucket` | p50 latency in microseconds for an inference bucket                                   | `4200`  |
| `betterdb_inference_bucket_p95_us` | gauge | `bucket` | p95 latency in microseconds for an inference bucket                                   | `18500` |
| `betterdb_inference_bucket_p99_us` | gauge | `bucket` | p99 latency in microseconds for an inference bucket                                   | `31000` |
| `betterdb_inference_unhealthy`     | gauge | `bucket` | Whether a bucket is unhealthy (p50 > 10 ms for `FT.SEARCH:*`): 1 unhealthy, 0 healthy | `0`     |
| `betterdb_inference_sla_breach`    | gauge | `index`  | Whether the configured per-index p99 SLA is currently breached: 1 breached, 0 ok      | `0`     |

**Threshold-gating bias**: the source tables only store entries slower than the configured threshold directive (`commandlog-execution-slower-than` or `slowlog-log-slower-than`), so percentiles skew toward the tail. The `/inference-latency/profile` HTTP response exposes the active directive + value so consumers can qualify the number.

**Cardinality Warning**: `FT.SEARCH` buckets scale with the number of vector indexes per connection. `inference_sla_breach` only emits for indexes with an active SLA configured (Pro tier). Aggregate `read` / `write` buckets are constant cardinality.

### Server Info Metrics

Basic server identification and uptime.

| Metric                       | Type  | Labels                  | Description                     | Example  |
| ---------------------------- | ----- | ----------------------- | ------------------------------- | -------- |
| `betterdb_uptime_in_seconds` | gauge | -                       | Server uptime in seconds        | `864000` |
| `betterdb_instance_info`     | gauge | `version`, `role`, `os` | Instance information (always 1) | `1`      |

**Label Example**: `version="8.0.1"`, `role="master"`, `os="Linux 5.15.0"`

**Externally monitored (OTLP-push) connections**: `betterdb_instance_info` is a presence gauge. It requires at least one server-section field to be pushed (for example `server.os`, the version, or `server.uptime_in_seconds`), because a push containing only `replication.role` does not export it. Once the server section is present, it is exported when any of version, role or OS has been pushed, and a label that was not pushed is exported as `unknown` (for example `version="unknown",role="unknown",os="Linux"`). It is removed again when none of the three is pushed any more.

### Memory Metrics

Detailed memory usage and fragmentation tracking.

| Metric                                | Type  | Labels | Description                                    | Example      |
| ------------------------------------- | ----- | ------ | ---------------------------------------------- | ------------ |
| `betterdb_memory_used_bytes`          | gauge | -      | Total allocated memory in bytes                | `1073741824` |
| `betterdb_memory_used_rss_bytes`      | gauge | -      | RSS memory usage in bytes                      | `1200000000` |
| `betterdb_memory_used_peak_bytes`     | gauge | -      | Peak memory usage in bytes                     | `1500000000` |
| `betterdb_memory_max_bytes`           | gauge | -      | Maximum memory limit in bytes (0 if unlimited) | `2147483648` |
| `betterdb_memory_fragmentation_ratio` | gauge | -      | Memory fragmentation ratio                     | `1.15`       |
| `betterdb_memory_fragmentation_bytes` | gauge | -      | Memory fragmentation in bytes                  | `126000000`  |

### Stats Metrics

Operational statistics and throughput.

| Metric                                | Type  | Labels | Description                         | Example    |
| ------------------------------------- | ----- | ------ | ----------------------------------- | ---------- |
| `betterdb_connections_received_total` | gauge | -      | Total connections received          | `45678`    |
| `betterdb_commands_processed_total`   | gauge | -      | Total commands processed            | `12456789` |
| `betterdb_instantaneous_ops_per_sec`  | gauge | -      | Current operations per second       | `2500`     |
| `betterdb_instantaneous_input_kbps`   | gauge | -      | Current input kilobytes per second  | `125.5`    |
| `betterdb_instantaneous_output_kbps`  | gauge | -      | Current output kilobytes per second | `856.3`    |
| `betterdb_keyspace_hits_total`        | gauge | -      | Total keyspace hits                 | `9876543`  |
| `betterdb_keyspace_misses_total`      | gauge | -      | Total keyspace misses               | `234567`   |
| `betterdb_evicted_keys_total`         | gauge | -      | Total evicted keys                  | `1234`     |
| `betterdb_expired_keys_total`         | gauge | -      | Total expired keys                  | `56789`    |
| `betterdb_pubsub_channels`            | gauge | -      | Number of pub/sub channels          | `12`       |
| `betterdb_pubsub_patterns`            | gauge | -      | Number of pub/sub patterns          | `3`        |
| `betterdb_rejected_connections_total` | gauge | -      | Connections refused because `maxclients` was reached | `0` |
| `betterdb_sync_full_total`            | gauge | -      | Full resyncs this node has served to replicas        | `2` |
| `betterdb_sync_partial_ok_total`      | gauge | -      | Partial resync requests accepted                     | `14` |
| `betterdb_sync_partial_err_total`     | gauge | -      | Partial resync requests denied (each forces a full sync) | `1` |
| `betterdb_net_input_bytes_total`      | gauge | -      | Total bytes read from the network                    | `9876543210` |
| `betterdb_net_output_bytes_total`     | gauge | -      | Total bytes written to the network                   | `12345678901` |
| `betterdb_error_replies_total`        | gauge | -      | Total error replies sent to clients (Redis 6.2+ / Valkey; omitted on older servers) | `37` |

The counters above are cumulative since the server started (they reset on restart), so use `rate()` or `increase()` on them. `sync_*` counts resyncs this node **served** as a primary; on a replica they only move for replicas chained below it. These counters are exported under `full` only. They are typed as gauges here because Monitor sets them to the server's own totals; the OTLP export sends them as gauges in `mirror` mode and as cumulative sums in `semconv` mode, or delta sums when `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE` is `delta` (see [OpenTelemetry export modes](opentelemetry.md#export-modes)).

### CPU Metrics

Server CPU consumption from the Valkey/Redis INFO CPU section.

| Metric                            | Type  | Labels       | Description                                                  | Example  |
| --------------------------------- | ----- | ------------ | ------------------------------------------------------------ | -------- |
| `betterdb_cpu_sys_seconds_total`  | gauge | `connection` | Cumulative system CPU time consumed by the server in seconds | `123.45` |
| `betterdb_cpu_user_seconds_total` | gauge | `connection` | Cumulative user CPU time consumed by the server in seconds   | `456.78` |

**System vs User CPU**

`cpu_sys_seconds_total` tracks time the CPU spent in kernel space on behalf of the Valkey process - network I/O syscalls, memory allocation, and other OS-level operations. `cpu_user_seconds_total` tracks time spent executing Valkey's own code in userspace - command processing, data structure operations, Lua scripts, and so on.

For a lightly loaded instance, system CPU is typically higher than user because most work is network I/O. A spike in user CPU points to CPU-intensive commands (large `SORT` operations, complex Lua scripts, big key scans). A spike in system CPU points to network or memory pressure.

**Note**: These are cumulative counters exposed as gauges. Use `rate()` in PromQL to compute per-second CPU usage.

### Replication Metrics

Replication status and offset tracking.

| Metric                                | Type  | Labels    | Description                                                                                 | Example     |
| ------------------------------------- | ----- | --------- | ------------------------------------------------------------------------------------------- | ----------- |
| `betterdb_connected_slaves`           | gauge | -         | Number of connected replicas                                                                | `2`         |
| `betterdb_repl_output_buffer_ratio`   | gauge | `replica` | Replica output buffer size as a fraction of the client-output-buffer-limit slave hard limit | `0.12`      |
| `betterdb_replication_offset`         | gauge | -         | Replication offset                                                                          | `123456789` |
| `betterdb_master_link_up`             | gauge | -         | 1 if link to master is up (replica only)                                                    | `1`         |
| `betterdb_master_last_io_seconds_ago` | gauge | -         | Seconds since last I/O with master (replica only)                                           | `2`         |

**Note**: after a failover, the previous role's series (`betterdb_connected_slaves` or `betterdb_master_link_up` / `betterdb_master_last_io_seconds_ago`) are removed, and `betterdb_instance_info` keeps one series per connection.

### Keyspace Metrics

Per-database key statistics.

| Metric                            | Type  | Labels | Description                                  | Example  |
| --------------------------------- | ----- | ------ | -------------------------------------------- | -------- |
| `betterdb_db_keys`                | gauge | `db`   | Total keys in database                       | `125000` |
| `betterdb_db_keys_expiring`       | gauge | `db`   | Keys with expiration in database             | `45000`  |
| `betterdb_db_avg_ttl_seconds`     | gauge | `db`   | Average TTL in seconds                       | `3600`   |
| `betterdb_keyspace_keys`          | gauge | -      | Total keys across all databases              | `125000` |
| `betterdb_keyspace_keys_expiring` | gauge | -      | Keys with an expiration across all databases | `45000`  |

**Label Example**: `db="0"`, `db="1"` — the bare logical-database index (not `db0`), consistent with the key-analytics and keysize families so a PromQL join on `db` across all of them matches.

**Externally monitored (OTLP-push) connections**: `betterdb_db_keys_expiring` is exported for databases whose expiry count was pushed, and `betterdb_db_avg_ttl_seconds` for databases whose average TTL was pushed. Each is omitted, never reported as 0, when its value was not pushed. `betterdb_keyspace_keys_expiring` is omitted when no database pushed an expiry count.

### Key Size Metrics

Key memory per pattern, per tracked key, and the whole-keyspace size distribution. Two data sources with different cadences:

- The **pattern and per-key gauges** come from the latest key analytics run (a Pro feature; the collector runs every `KEY_ANALYTICS_INTERVAL_MS`, default 5 minutes). Values hold between runs. When no run newer than 3× the collector interval exists for a connection — feature disabled, managed service, non-owning topology member, collector stopped — the series are removed, never zero-filled. The exporter re-reads the stored run every 30 seconds.
- **`betterdb_keysize_bucket_keys`** reads `INFO keysizes` directly (server-maintained; Redis 8.0+ — no Valkey version emits the section yet), refreshed every 30 seconds. Servers without the section export no series. Cluster members are monitored as their own connections, so these series are per node; the pattern and per-key gauges live under the label of the connection that owns key analytics — a standalone connection, a cluster seed, or the **current sentinel primary** (after a failover the series move to the new primary's `connection` label).

| Metric                                  | Type  | Labels                          | Description                                                                        | Example   |
| --------------------------------------- | ----- | ------------------------------- | ---------------------------------------------------------------------------------- | --------- |
| `betterdb_key_pattern_memory_bytes`     | gauge | `pattern`, `db`                 | Estimated total memory of keys matching pattern in a logical database, extrapolated from the sampled keys of the latest run (not the raw sampled sum) | `1048576` |
| `betterdb_key_pattern_avg_memory_bytes` | gauge | `pattern`, `db`                 | Average per-key memory across the sampled keys matching pattern in a logical database                   | `1024`    |
| `betterdb_key_pattern_max_memory_bytes` | gauge | `pattern`, `db`                 | Largest single-key memory among the sampled keys matching pattern in a logical database                 | `65536`   |
| `betterdb_key_pattern_keys`             | gauge | `pattern`, `db`                 | Estimated keys matching pattern in a logical database (extrapolated from the sample)                    | `1000`    |
| `betterdb_key_memory_bytes`             | gauge | `key`, `type`, `db`             | Memory of a single tracked key (the collector's tracked keys ranked by memory; a huge-by-memory key the collector did not track may be absent) | `65536`   |
| `betterdb_key_cardinality`              | gauge | `key`, `type`, `db`             | Elements in a tracked collection key, or byte length for strings                   | `4000`    |
| `betterdb_keysize_bucket_keys`          | gauge | `db`, `type`, `metric`, `bucket` | Keys per `INFO keysizes` bucket; `metric="sizes"` is byte length, `"items"` is element count. Per node, so with several connections (or auto-registered replicas) selected the counts sum across nodes — select a single connection for a true per-server distribution. `type` is normalized to the singular form (`string`, `hash`, …) and `db` to the bare logical-database index (`0`, `1`, … — not `db0`), so both join with the per-pattern (`pattern`, `db`) and per-key (`key`, `type`, `db`) families | `655`     |

**Cardinality bounds**: pattern series are capped at the top `METRICS_KEY_PATTERNS_TOP_N` patterns by total memory (default 100, `0` disables them). Per-key series are capped at the top `METRICS_KEY_DETAILS_TOP_N` keys by memory (default 10, maximum 50, `0` disables only the per-key family). Per-key series put raw key names in the `key` label — keep the cap conservative, or disable the family, if key names embed user identifiers. Bucket series are bounded by the server: one per populated database × data type × log2 bucket.

**Sampling note**: pattern memory and key counts are extrapolated from a sample (`sampled value / sampling ratio`), so on a keyspace larger than the sample they are estimates, not exact totals. `*_avg_memory_bytes` and `*_max_memory_bytes` describe only the sampled keys.

**Label Example**: `pattern="user:*"`, `key="user:1:profile"`, `type="hash"`, `db="0"`, `metric="sizes"`, `bucket="16K"`

### Persistence Metrics

RDB and AOF persistence status from the Valkey/Redis INFO persistence section.

| Metric                                     | Type  | Labels | Description                                 | Example      |
| ------------------------------------------ | ----- | ------ | ------------------------------------------- | ------------ |
| `betterdb_rdb_changes_since_last_save`     | gauge | -      | Writes since the last RDB save              | `128`        |
| `betterdb_rdb_last_save_timestamp_seconds` | gauge | -      | Unix time of the last successful RDB save   | `1737400000` |
| `betterdb_rdb_last_bgsave_ok`              | gauge | -      | 1 if the last RDB background save succeeded | `1`          |
| `betterdb_aof_enabled`                     | gauge | -      | 1 if AOF persistence is enabled             | `1`          |
| `betterdb_aof_last_bgrewrite_ok`           | gauge | -      | 1 if the last AOF rewrite succeeded         | `1`          |

### Cluster Metrics

Cluster mode health and slot distribution.

| Metric                            | Type  | Labels | Description                       | Example |
| --------------------------------- | ----- | ------ | --------------------------------- | ------- |
| `betterdb_cluster_enabled`        | gauge | -      | 1 if cluster mode is enabled      | `1`     |
| `betterdb_cluster_known_nodes`    | gauge | -      | Number of known cluster nodes     | `6`     |
| `betterdb_cluster_size`           | gauge | -      | Number of master nodes in cluster | `3`     |
| `betterdb_cluster_slots_assigned` | gauge | -      | Number of assigned slots          | `16384` |
| `betterdb_cluster_slots_ok`       | gauge | -      | Number of slots in OK state       | `16384` |
| `betterdb_cluster_slots_fail`     | gauge | -      | Number of slots in FAIL state     | `0`     |
| `betterdb_cluster_slots_pfail`    | gauge | -      | Number of slots in PFAIL state    | `0`     |

#### Cluster Slot Metrics (Valkey 8.0+)

| Metric                                          | Type  | Labels | Description                                                  | Example   |
| ----------------------------------------------- | ----- | ------ | ------------------------------------------------------------ | --------- |
| `betterdb_cluster_slot_keys`                    | gauge | `slot` | Keys in cluster slot                                         | `512`     |
| `betterdb_cluster_slot_cpu_usec_total`          | gauge | `slot` | CPU time spent on the slot in microseconds, cumulative       | `4560000` |
| `betterdb_cluster_slot_network_bytes_in_total`  | gauge | `slot` | Bytes received for the slot, cumulative                      | `98765`   |
| `betterdb_cluster_slot_network_bytes_out_total` | gauge | `slot` | Bytes sent for the slot, cumulative                          | `12345`   |

**Availability**: Only populated when connected to a Valkey 8.0+ cluster. Read from every primary, since a node only reports the slots it owns; with cluster auto-registration only the seed connection exports them, so each slot appears once. Coverage can be partial: a primary that fails or times out keeps its last series until they are older than the staleness bound, and when no primary can be reached directly only the connection's own node is read. The `_total` series need `cluster-slot-stats-enabled yes` on every node and are left out otherwise. They are cumulative, so use `rate()`; they reset when a slot moves or its node restarts. Limited to the top `METRICS_SLOT_STATS_TOP_N` slots by key count plus the top N by cumulative CPU (default 100; `0` disables), so a slot that only just became hot can be missing. A slot that leaves both lists is removed rather than reported as 0. Not exported under `vitals`.

#### Cluster Shard Load Metrics (Valkey 8.0+)

| Metric                                               | Type  | Labels            | Description                                                                 | Example  |
| ---------------------------------------------------- | ----- | ----------------- | --------------------------------------------------------------------------- | -------- |
| `betterdb_cluster_shard_cpu_usec_per_second`         | gauge | `node`, `node_id` | CPU microseconds per second spent on the slots of the shard                 | `412000` |
| `betterdb_cluster_shard_network_bytes_in_per_second` | gauge | `node`, `node_id` | Bytes per second received for the slots of the shard                        | `98000`  |
| `betterdb_cluster_shard_network_bytes_out_per_second`| gauge | `node`, `node_id` | Bytes per second sent for the slots of the shard, replication included      | `120000` |
| `betterdb_cluster_shard_cpu_share`                   | gauge | `node`, `node_id` | The shard's part of the cluster-wide per-slot CPU rate, from 0 to 1         | `0.62`   |
| `betterdb_cluster_shard_network_share`               | gauge | `node`, `node_id` | The shard's part of the cluster-wide per-slot network rate, in plus out, replication included | `0.55`   |
| `betterdb_cluster_shard_slots`                       | gauge | `node`, `node_id` | Slots the shard owns, as counted for its load                               | `5461`   |

A shard is one slot-owning primary: `node` is its address and `node_id` its cluster node id. A CPU share far above `1 / number of shards` means the load is skewed onto that shard.

**Network is not client traffic alone**: Valkey adds the bytes of the replication stream to a slot's bytes out once per replica. A shard with more writes, or a primary with more replicas, therefore sends more and takes a larger network share than a shard serving the same client traffic. Use the CPU share to find skewed client load.

**How the rates are made**: every poll already reads the usage counters of every slot from every primary for the slot metrics above. The rate of each slot is the change since the previous poll divided by the time between them, smoothed over about 30 seconds, and a shard's rate is the sum over the slots it owns. This covers all slots, not only the top `METRICS_SLOT_STATS_TOP_N`, and costs no extra command.

**Availability**: needs a Valkey 8.0+ cluster with `cluster-slot-stats-enabled yes` on every node, and the cluster-wide slot read, so nothing is exported under `vitals`, with `METRICS_SLOT_STATS_TOP_N=0`, or for a cluster whose nodes are registered one by one as separate connections. The first series appear after two complete polls. A poll in which any primary did not answer, or answered for fewer slots than it was asked for because a slot just moved, adds no new value: the last one stays until it is older than the staleness bound, then the series are removed. The same holds while the cluster topology cannot be read, and while polls run out of time before the slot read. A slot whose counter went down (its node restarted, or `CONFIG RESETSTAT` ran) or that moved to another shard is left out of the rates for one poll, so a shard that just received slots reads low for a moment and a primary that just restarted reads 0.

**Shares while slots settle**: a share worked out while some slots are left out would be too high for every other shard. So while any slot is left out, and for two polls after a slot changed owner, both shares stay at their last values and only the rates move. A shard that had no share before, such as one that just joined, gets no share series until then. During a long resharding the shares stay where they were before it started.

### Anomaly Detection Metrics

Real-time anomaly detection system metrics.

#### Event Metrics

| Metric                                   | Type    | Labels                                    | Description                                               | Example |
| ---------------------------------------- | ------- | ----------------------------------------- | --------------------------------------------------------- | ------- |
| `betterdb_anomaly_events_total`          | counter | `severity`, `metric_type`, `anomaly_type` | Total anomaly events detected                             | `42`    |
| `betterdb_anomaly_events_current`        | gauge   | `severity`                                | Unresolved anomalies by severity                          | `3`     |
| `betterdb_anomaly_by_severity`           | gauge   | `severity`                                | Anomalies in last hour by severity                        | `12`    |
| `betterdb_anomaly_by_metric`             | gauge   | `metric_type`                             | Anomalies in last hour by metric                          | `8`     |
| `betterdb_detector_config_updates_total` | counter | -                                         | Anomaly detector threshold updates that changed stored config (PATCH, DELETE, reset). No-op requests are not counted. | `3`     |

**Label Values**:

- `severity`: `info`, `warning`, `critical`
- `metric_type`: `connections`, `ops_per_sec`, `memory_used`, `input_kbps`, `output_kbps`, `slowlog_last_id`, `acl_denied`, `evicted_keys`, `blocked_clients`, `keyspace_misses`, `fragmentation_ratio`, `cpu_utilization`, `replication_role`
- `anomaly_type`: `spike`, `drop`

The three gauges are published per connection, under the connection the anomaly is stored under; sum over `connection` for a fleet-wide count. A connection with an anomaly in the last hour is published, including after it goes down. `betterdb_anomaly_events_current` and `betterdb_anomaly_by_severity` are also published at 0 for every user-added connection anomaly detection polls successfully, so a quiet one reads 0 rather than having no series; a quiet auto-registered node has no series, and neither does a quiet connection that is disconnected or failing, while one with an anomaly in the window keeps its series until it ages out. The window holds up to the 1,000 most recent anomalies of each connection and 10,000 in total. When the total is reached, the connection with the most anomalies loses its oldest first, so a noisy connection cannot push a quieter connection's anomalies out early. Retired and deleted connections never have series. `betterdb_anomaly_by_metric` series exist only for metric types with an anomaly in the last hour and are removed once those anomalies age out. An anomaly with no connection is not filed under the default connection: it has no `connection` label in Prometheus, matched by `{connection=""}`, and those series exist only while such anomalies are in the window. `betterdb_anomaly_events_total` counts each anomaly under the same connection as the gauges, and one with no connection without the label. Its series, and those of `betterdb_correlated_groups_total`, are removed when the connection is retired or deleted, unless another connection on the same `host:port` is still listed.

#### Correlation Metrics

| Metric                                   | Type    | Labels                | Description                     | Example |
| ---------------------------------------- | ------- | --------------------- | ------------------------------- | ------- |
| `betterdb_correlated_groups_total`       | counter | `pattern`, `severity` | Total correlated anomaly groups | `15`    |
| `betterdb_correlated_groups_by_severity` | gauge   | `severity`            | Groups in last hour by severity | `8`     |
| `betterdb_correlated_groups_by_pattern`  | gauge   | `pattern`             | Groups in last hour by pattern  | `5`     |

**Pattern Values**: `traffic_burst`, `batch_job`, `memory_pressure`, `slow_queries`, `auth_attack`, `connection_leak`, `cache_thrashing`, `node_failover`, `unknown`

The two gauges follow the same per-connection rules as the anomaly gauges above: `betterdb_correlated_groups_by_severity` is published at 0 for every polled user-added connection, `betterdb_correlated_groups_by_pattern` only for patterns seen in the last hour. Each group is counted once, under the connection it is stored under (its first member's), in the gauges and in `betterdb_correlated_groups_total` alike. A group whose members span several connections therefore appears under one of them only, and a sum over `connection` counts every group exactly once. A group with no connection has no `connection` label.

#### Buffer Stats Metrics

| Metric                           | Type  | Labels        | Description                             | Example |
| -------------------------------- | ----- | ------------- | --------------------------------------- | ------- |
| `betterdb_anomaly_buffer_ready`  | gauge | `metric_type` | Buffer ready state (1=ready, 0=warming) | `1`     |
| `betterdb_anomaly_buffer_mean`   | gauge | `metric_type` | Rolling mean for anomaly detection      | `2450`  |
| `betterdb_anomaly_buffer_stddev` | gauge | `metric_type` | Rolling stddev for anomaly detection    | `125.5` |

#### Replication Signal Metrics

Values behind the replication divergence and backlog detectors. The `node` label is the address (`host:port`) of the primary that was read: the connection's own node, or each primary that BetterDB checks for a cluster or Sentinel connection. The `replica` label is the replica's address as that primary reports it.

| Metric                                             | Type  | Labels            | Description                                                                          | Example    |
| -------------------------------------------------- | ----- | ----------------- | ------------------------------------------------------------------------------------ | ---------- |
| `betterdb_replication_gap_bytes`                   | gauge | `node`, `replica` | Replica offset gap behind its primary in the latest closed divergence window          | `1048576`  |
| `betterdb_replication_seconds_behind`              | gauge | `node`, `replica` | Estimated seconds the replica trails its primary in the latest closed window          | `2.5`      |
| `betterdb_replication_divergence_level`            | gauge | `node`, `replica` | Divergence level: `0` none, `1` warning, `2` critical                                 | `1`        |
| `betterdb_replication_write_rate_bytes_per_second` | gauge | `node`            | Smoothed replication stream write rate of the primary                                 | `524288`   |
| `betterdb_replication_backlog_coverage_seconds`    | gauge | `node`            | `repl-backlog-size` divided by the write rate: how many seconds of writes the backlog holds | `120`  |

The three per-replica series appear once the first divergence window closes for that replica, and `betterdb_replication_seconds_behind` is absent while the write rate is unknown or 0. `betterdb_replication_write_rate_bytes_per_second` is absent until a rate is known, and `betterdb_replication_backlog_coverage_seconds` is also absent while the backlog size is unknown or the write rate is 0. A replica that stops being reported, and a primary that leaves the topology, lose their series. Every primary of the connection is checked: up to 64 are read per poll, and with more they are read in rotation, where a primary that waits its turn keeps its series. When the topology itself cannot be read (`CLUSTER NODES` fails, or Sentinel has not reported its primaries yet), the other primaries lose their series until it can.

#### Connection Churn and Retry Metrics

Inputs and live state of the retry amplification detector, one series per primary (`node`, as above).

| Metric                                     | Type  | Labels | Description                                                       | Example |
| ------------------------------------------ | ----- | ------ | ----------------------------------------------------------------- | ------- |
| `betterdb_connections_received_per_second` | gauge | `node` | New client connections accepted per second since the previous poll | `35`    |
| `betterdb_connection_churn_per_op`         | gauge | `node` | New connections per command processed (connects/s ÷ ops/s, with ops/s at least 1) | `0.04`  |
| `betterdb_retry_amplification_state`       | gauge | `node` | Retry amplification classification: `0` none, `1` candidate (hot windows seen, not yet confirmed), `2` amplifying | `0` |

The two rate gauges are absent until two polls have produced a connection rate. `betterdb_retry_amplification_state` is reported on every poll of a primary; a node that becomes a replica loses all three series.

#### Fan-out Coverage Metrics

How much of a cluster or Sentinel topology the per-node fan-out behind the replication, retry and reshard detectors reached on its latest cycle.

| Metric                              | Type  | Labels  | Description                                                                                  | Example |
| ----------------------------------- | ----- | ------- | -------------------------------------------------------------------------------------------- | ------- |
| `betterdb_anomaly_fanout_primaries` | gauge | `state` | Other primaries of the connection by outcome: `checked` (read this cycle, or on its last turn when the primaries are read in rotation), `unreachable` (flagged down, in retry backoff, or failed to answer), `auth_failed` (refused the credentials with `WRONGPASS`, `NOAUTH` or `NOPERM`), `skipped` (not read yet: waiting for its first turn in the rotation, or for its first read after the topology flagged it down; `0` once the first sweep ends and every recovered primary has been read), `not_dialed` (listed by the topology but not dialed: a Sentinel without usable data-node credentials, an SSH-tunnelled Sentinel, an agent connection, or a cycle that failed before its reads, including when the deployment has no cluster discovery) | `3` |
| `betterdb_anomaly_fanout_gap`       | gauge | `reason` | `1` for why the fan-out dialed no primary this cycle: one of the `reason` values of [`GET /api/anomaly/coverage`](./anomaly-detection.md#get-fan-out-coverage) other than `not_applicable`, including `covered_elsewhere` and `no_targets`. Absent while the fan-out reads primaries | `1` |
| `betterdb_anomaly_fanout_sweep_seconds` | gauge | - | Seconds the read schedule of the connection's fan-out takes to go through every readable primary once, worked out from the poll interval, not measured: the poll interval with up to 64 primaries, longer when they are read in rotation. Absent while the fan-out reads no primary | `40` |

All five `betterdb_anomaly_fanout_primaries` series are set on every poll of a cluster or Sentinel connection. A Sentinel connection without data-node credentials reports its unchecked primaries under `not_dialed` (see [anomaly detection](./anomaly-detection.md#replication_divergence) for what to set). Primaries monitored as their own connection, and primaries another connection checks, are counted under none of the states, so a fully covered connection can report `0` everywhere; `betterdb_anomaly_fanout_gap` tells that apart from a topology that could not be read (`reason="topology_unreadable"` against `covered_elsewhere` or `no_targets`). A primary the topology flags as down is counted by one connection only (a connection whose topology still reaches it takes it over and reads it, and leaves it to the down holder until a read succeeds); any other primary whose read failed is counted `unreachable` (or `auth_failed`) by each connection that tried it, until one reads it. A standalone connection has no series, and the series of a connection no longer polled (disconnected, for example) are removed once 3 poll intervals (at least 30 seconds) pass, on the next poll of any connection, summary update or API read.

#### Incident Metrics

| Metric                     | Type  | Labels              | Description                                                                 | Example |
| -------------------------- | ----- | ------------------- | --------------------------------------------------------------------------- | ------- |
| `betterdb_incident_active` | gauge | `pattern`, `status` | Open incidents per connection, by matched pattern and recovery status | `1` |

**Label Values**:

- `pattern`: each sequence pattern the incident matched (for example `retry_storm`, `backlog_exhaustion`), or `none` when it matched none. An incident that matched two patterns is counted under both.
- `status`: `active`, `recovering`, `degraded`. Recovered incidents and incidents whose recovery is unknown are not counted.

An incident that spans several connections is counted under each of them, so unlike the correlated group gauges, a sum over `connection` counts such an incident more than once; connections that share a `host:port` count it once. An incident with no connection has no `connection` label (matched by `{connection=""}`) rather than being filed under the default connection. Retired and deleted connections are not counted. An incident stays counted for as long as it is open, up to the 30-day incident lookback, including after a restart. The gauge refreshes on the anomaly summary interval, and a pattern and status pair with no open incident loses its series. Unlike the other per-connection gauges, it is kept while the connection is stale, so an incident on a node that went down stays visible. If incidents cannot be read from storage, the last values are kept; after three failed refreshes in a row the series are removed.

### Metric Forecasting Metrics

Forward-looking projections of when a tracked metric will reach its configured ceiling.

| Metric                                           | Type  | Labels        | Description                                                       | Example |
| ------------------------------------------------ | ----- | ------------- | ----------------------------------------------------------------- | ------- |
| `betterdb_metric_forecast_time_to_limit_seconds` | gauge | `metric_kind` | Projected seconds until the metric reaches its configured ceiling | `3600`  |

### CVE Detection Metrics

Latest CVE scan rollup per connection. Updated on storage-based poll.

| Metric                       | Type  | Labels                   | Description                                                           | Example |
| ---------------------------- | ----- | ------------------------ | --------------------------------------------------------------------- | ------- |
| `betterdb_cve_findings`      | gauge | `connection`, `severity` | Current CVE findings by severity from the latest scan                 | `2`     |
| `betterdb_cve_kev`           | gauge | `connection`             | Current KEV-exploited CVE findings from the latest scan               | `1`     |
| `betterdb_cve_dataset_stale` | gauge | `connection`             | Whether the CVE scan is partial or sources are missing: 1 stale, 0 ok | `0`     |

### KV Cache Metrics

LMCache footprint and hit rate per connection (Pro). Footprint series update on each footprint collection; hit-rate series update once a minute. Not exported under the `vitals` profile. See [KV Cache Monitoring](kv-cache-monitoring).

| Metric                       | Type  | Labels                          | Description                                     | Example  |
| ---------------------------- | ----- | ------------------------------- | ----------------------------------------------- | -------- |
| `betterdb_kv_cache_hit_rate` | gauge | `connection`, `connection_id`, `engine`, `model` | LMCache token hit rate over the last 15 minutes | `0.62`   |
| `betterdb_kv_cache_chunks`   | gauge | `connection`, `connection_id`, `model`           | Estimated LMCache chunks stored                 | `12480`  |
| `betterdb_kv_cache_bytes`    | gauge | `connection`, `connection_id`, `model`           | Estimated bytes held by LMCache keys            | `4.4e10` |

### Internal Metrics

BetterDB Monitor application health metrics.

| Metric                                       | Type      | Labels       | Description                                                                                         | Example                                            |
| -------------------------------------------- | --------- | ------------ | --------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `betterdb_polls_total`                       | counter   | -            | Total number of poll cycles completed                                                               | `123456`                                           |
| `betterdb_poll_duration_seconds`             | histogram | `service`    | Duration of poll cycles in seconds                                                                  | buckets: 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10 |
| `betterdb_poll_stale`                        | gauge     | `connection` | `1` when the connection has had no successful `INFO` read within the staleness bound, `0` otherwise | `0`                                                |
| `betterdb_otlp_metric_points_accepted_total` | counter   | -            | OTLP metric data points accepted into external connections                                          | `1024`                                             |
| `betterdb_otlp_metric_points_dropped_total`  | counter   | `reason`     | OTLP metric data points dropped, by reason (see [drop reasons](opentelemetry.md))                   | `3`                                                |

**Service Values**: Names of polling services (audit, client-analytics, metrics, etc.)

**Staleness**: If a connection has no successful `INFO` read within `PROMETHEUS_STALENESS_MS` (default: 3 × `PROMETHEUS_POLL_INTERVAL_MS`), all of its gauge series are removed from the exposition and from the OTLP mirror. A dead or wedged connection then shows up as a gap instead of a flat line. Counters and `betterdb_poll_stale` stay, so `betterdb_poll_stale == 1` tells a stale connection apart from one that was never collected. The anomaly summary gauges (`betterdb_anomaly_events_current`, `betterdb_anomaly_by_severity`, `betterdb_anomaly_by_metric`, `betterdb_correlated_groups_by_severity`, `betterdb_correlated_groups_by_pattern`) and `betterdb_incident_active` are the exception: they describe recorded anomalies rather than the last poll, so they stay while the connection is stale. INFO-based series return on the next successful poll; series owned by other collectors (commandstats and inference latency refresh every 60s, the vector index every 30s) return on their own refresh cycle instead. `betterdb_poll_stale` reflects `INFO` reachability only. The storage-based refresh (ACL audit and client analytics gauges) runs separately and cannot delay `INFO` polls or the scrape response, so a slow storage backend no longer marks a connection stale; if that refresh overruns a poll tick, a warning is logged once per connection per 5 minutes. The client analytics gauges are absent until the aggregator's first run (within 15 seconds of startup). Deleting a connection removes its gauge series on the next poll cycle, not immediately, and a connection whose `host:port` changes has the series under its old label removed the same way. For an OTLP-push connection the clock starts only once its pushed data goes stale: its series keep their last pushed values for `OTEL_METRICS_STALE_AFTER_MS` (default 5 minutes) after the last push, then disappear after the staleness bound.

**Alerting note**: this is a behaviour change — alert rules that test a gauge's value directly (e.g. `betterdb_inference_unhealthy == 1`) will now resolve when a connection dies or is removed, since the series disappears instead of holding its last value. Alert on `betterdb_poll_stale == 1` as well to catch that case.

### Node.js Process Metrics

Standard process metrics provided by `prom-client` with `betterdb_` prefix.

#### CPU & Memory

| Metric                                      | Type    | Description                                     |
| ------------------------------------------- | ------- | ----------------------------------------------- |
| `betterdb_process_cpu_user_seconds_total`   | counter | Total user CPU time spent in seconds            |
| `betterdb_process_cpu_system_seconds_total` | counter | Total system CPU time spent in seconds          |
| `betterdb_process_cpu_seconds_total`        | counter | Total user and system CPU time spent in seconds |
| `betterdb_process_resident_memory_bytes`    | gauge   | Resident memory size in bytes                   |
| `betterdb_process_virtual_memory_bytes`     | gauge   | Virtual memory size in bytes                    |
| `betterdb_process_heap_bytes`               | gauge   | Process heap size in bytes                      |

#### File Descriptors

| Metric                      | Type  | Description                             |
| --------------------------- | ----- | --------------------------------------- |
| `betterdb_process_open_fds` | gauge | Number of open file descriptors         |
| `betterdb_process_max_fds`  | gauge | Maximum number of open file descriptors |

#### Event Loop

| Metric                                         | Type  | Description                                      |
| ---------------------------------------------- | ----- | ------------------------------------------------ |
| `betterdb_nodejs_eventloop_lag_seconds`        | gauge | Lag of event loop in seconds                     |
| `betterdb_nodejs_eventloop_lag_min_seconds`    | gauge | Minimum recorded event loop delay                |
| `betterdb_nodejs_eventloop_lag_max_seconds`    | gauge | Maximum recorded event loop delay                |
| `betterdb_nodejs_eventloop_lag_mean_seconds`   | gauge | Mean of recorded event loop delays               |
| `betterdb_nodejs_eventloop_lag_stddev_seconds` | gauge | Standard deviation of recorded event loop delays |
| `betterdb_nodejs_eventloop_lag_p50_seconds`    | gauge | 50th percentile of recorded event loop delays    |
| `betterdb_nodejs_eventloop_lag_p90_seconds`    | gauge | 90th percentile of recorded event loop delays    |
| `betterdb_nodejs_eventloop_lag_p99_seconds`    | gauge | 99th percentile of recorded event loop delays    |

#### Heap & GC

| Metric                                            | Type      | Labels  | Description                                                     |
| ------------------------------------------------- | --------- | ------- | --------------------------------------------------------------- |
| `betterdb_nodejs_heap_size_total_bytes`           | gauge     | -       | Process heap size from Node.js in bytes                         |
| `betterdb_nodejs_heap_size_used_bytes`            | gauge     | -       | Process heap size used from Node.js in bytes                    |
| `betterdb_nodejs_external_memory_bytes`           | gauge     | -       | Node.js external memory size in bytes                           |
| `betterdb_nodejs_heap_space_size_total_bytes`     | gauge     | `space` | Process heap space size total in bytes                          |
| `betterdb_nodejs_heap_space_size_used_bytes`      | gauge     | `space` | Process heap space size used in bytes                           |
| `betterdb_nodejs_heap_space_size_available_bytes` | gauge     | `space` | Process heap space size available in bytes                      |
| `betterdb_nodejs_gc_duration_seconds`             | histogram | `kind`  | Garbage collection duration (major, minor, incremental, weakcb) |

## Scrape Configuration

### Basic Prometheus Configuration

```yaml
scrape_configs:
  - job_name: 'betterdb'
    static_configs:
      - targets: ['localhost:3001']
    metrics_path: '/api/prometheus/metrics'
    scrape_interval: 15s
    scrape_timeout: 10s
    authorization:
      type: Bearer
      credentials: '<PROMETHEUS_METRICS_TOKEN>'
```

### Multi-Instance Setup

```yaml
scrape_configs:
  - job_name: 'betterdb'
    static_configs:
      - targets:
          - 'betterdb-prod-1:3001'
          - 'betterdb-prod-2:3001'
          - 'betterdb-staging:3001'
        labels:
          env: 'production'
    metrics_path: '/api/prometheus/metrics'
    scrape_interval: 15s
```

If `PROMETHEUS_METRICS_TOKEN` is set, add the `authorization` block from the basic example above.

### With Service Discovery (Kubernetes)

```yaml
scrape_configs:
  - job_name: 'betterdb'
    kubernetes_sd_configs:
      - role: pod
    relabel_configs:
      - source_labels: [__meta_kubernetes_pod_label_app]
        action: keep
        regex: betterdb-monitor
      - source_labels: [__meta_kubernetes_pod_ip]
        action: replace
        target_label: __address__
        replacement: '${1}:3001'
    metrics_path: '/api/prometheus/metrics'
    scrape_interval: 15s
```

If `PROMETHEUS_METRICS_TOKEN` is set, add the `authorization` block from the basic example above.

## Useful PromQL Queries

### Anomaly Detection

```promql
# Anomaly detection rate (events per minute)
rate(betterdb_anomaly_events_total[5m]) * 60

# Critical anomalies in last hour
betterdb_anomaly_by_severity{severity="critical"}

# Detection system readiness percentage
sum(betterdb_anomaly_buffer_ready) / count(betterdb_anomaly_buffer_ready) * 100

# Memory pressure incidents in last hour
increase(betterdb_correlated_groups_total{pattern="memory_pressure"}[1h])

# Top metrics causing anomalies
topk(5, betterdb_anomaly_by_metric)

# Unresolved critical anomalies
betterdb_anomaly_events_current{severity="critical"}
```

### Replication, Retry and Incident Signals

```promql
# Largest replica gap per primary
max by (connection, node) (betterdb_replication_gap_bytes)

# Replicas currently at critical divergence
betterdb_replication_divergence_level == 2

# Primaries whose backlog holds less than 60 seconds of writes
betterdb_replication_backlog_coverage_seconds < 60

# Primaries in a confirmed retry storm
betterdb_retry_amplification_state == 2

# Connection churn per primary, smoothed
avg_over_time(betterdb_connections_received_per_second[5m])

# Open incident-connection pairs by pattern (an incident spanning two connections counts twice)
sum by (pattern) (betterdb_incident_active)

# Cluster or Sentinel connections with primaries the fan-out does not check
sum without (state) (betterdb_anomaly_fanout_primaries{state!="checked"}) > 0

# Of those, the ones whose fan-out checks no primary at all
sum without (state) (betterdb_anomaly_fanout_primaries{state!="checked"}) > 0
  unless ignoring(state) betterdb_anomaly_fanout_primaries{state="checked"} > 0

# Connections whose fan-out dials nothing for a reason other than full coverage
betterdb_anomaly_fanout_gap{reason!~"covered_elsewhere|no_targets"}

# Connections that check each primary less often than once a minute
betterdb_anomaly_fanout_sweep_seconds > 60

# Share of a connection's primaries the fan-out could not reach
betterdb_anomaly_fanout_primaries{state="unreachable"}
  / ignoring(state) sum without (state) (betterdb_anomaly_fanout_primaries)
```

### CPU Utilization

```promql
# Per-second CPU usage (system + user combined)
rate(betterdb_cpu_sys_seconds_total[5m]) + rate(betterdb_cpu_user_seconds_total[5m])

# System vs user CPU breakdown
rate(betterdb_cpu_sys_seconds_total[5m])
rate(betterdb_cpu_user_seconds_total[5m])
```

### Memory & Performance

```promql
# Memory usage percentage (if maxmemory is set)
(betterdb_memory_used_bytes / betterdb_memory_max_bytes) * 100

# Memory fragmentation ratio (alert if > 1.5)
betterdb_memory_fragmentation_ratio

# Cache hit rate percentage
(betterdb_keyspace_hits_total / (betterdb_keyspace_hits_total + betterdb_keyspace_misses_total)) * 100

# Operations per second trend
rate(betterdb_commands_processed_total[5m])

# Network throughput (combined input + output)
betterdb_instantaneous_input_kbps + betterdb_instantaneous_output_kbps

# Network throughput from the cumulative byte counters (bytes/second)
rate(betterdb_net_input_bytes_total[5m]) + rate(betterdb_net_output_bytes_total[5m])

# Connections refused because maxclients was reached (per minute)
increase(betterdb_rejected_connections_total[1m])

# Error replies per second
rate(betterdb_error_replies_total[5m])

# Share of resync requests that fell back to a full sync
increase(betterdb_sync_full_total[1h]) / clamp_min(increase(betterdb_sync_full_total[1h]) + increase(betterdb_sync_partial_ok_total[1h]), 1)
```

### Client Analytics

```promql
# Connection growth rate
rate(betterdb_connections_received_total[5m])

# Current connection count by user
sum by (user) (betterdb_client_connections_by_user)

# Peak vs current connections
betterdb_client_connections_peak - betterdb_client_connections_current
```

### Slowlog Analysis

```promql
# Top 5 slow query patterns
topk(5, betterdb_slowlog_pattern_count)

# Slowest query patterns by average duration
topk(5, betterdb_slowlog_pattern_avg_duration_us)

# Slowlog growth rate
rate(betterdb_slowlog_length[5m])

# Entries BetterDB never read, per log, in the last hour
sum by (connection, log) (increase(betterdb_log_capture_lost_entries_total[1h])) > 0
```

### Cluster Health

```promql
# Cluster slot health percentage
(betterdb_cluster_slots_ok / betterdb_cluster_slots_assigned) * 100

# Failed slots alert
betterdb_cluster_slots_fail + betterdb_cluster_slots_pfail

# Replication lag (for replicas)
betterdb_master_last_io_seconds_ago
```

### Application Health

```promql
# BetterDB Monitor event loop lag (alert if > 100ms)
betterdb_nodejs_eventloop_lag_p99_seconds > 0.1

# Poll duration 99th percentile
histogram_quantile(0.99, rate(betterdb_poll_duration_seconds_bucket[5m]))

# High cardinality metric check (client names)
count(betterdb_client_connections_by_name)
```

## Alertmanager Rules

The following alert rules are production-ready. See `docs/alertmanager-rules.yml` for the complete YAML configuration; on Kubernetes the Helm chart installs the same file as a `PrometheusRule` (`metrics.prometheusRule.enabled=true`, see the [Kubernetes guide](install/kubernetes.md#prometheus-operator-and-grafana)).

Every alert carries the monitored instance in its `connection` label, and rules that aggregate keep `namespace`, `job` and `connection`, so a monitor watching several instances raises one alert per instance (except `BetterDBUnresolvedCriticalAnomalies` and `BetterDBPersistentAnomalies`, which are fleet-wide per monitor and aggregate `by (namespace, job, instance)`, so each monitor pod behind a Service keeps its own count) and two releases watching the same instance stay separate. The anomaly and correlated-group counters only appear on their first increment, so the counter rules use `(m unless m offset W) or increase(m[W])`: a series that did not exist `W` ago counts at its current value, so the first event of a new label set alerts, including the first one after a monitor restart that comes more than `W` after it. One case is missed: when a label set stood at `1` just before the restart and its first event after it comes within `W`, both sides see an unchanged `1` (the old sample is still inside the offset, and `increase()` sees no decrease to treat as a reset), so that event does not alert. Name the instance in your own rules' annotations through the `connection` label, not `instance`: `instance` is the scrape target, which is the monitor itself, not the Valkey/Redis instance.

### Critical Alerts

**BetterDBCriticalAnomaly** - Fires immediately when a critical anomaly is detected

```promql
sum by (namespace, job, connection, metric_type) ((betterdb_anomaly_events_total{severity="critical"} unless betterdb_anomaly_events_total{severity="critical"} offset 5m) or increase(betterdb_anomaly_events_total{severity="critical"}[5m])) > 0
```

**BetterDBMemoryPressure** - Memory pressure pattern detected

```promql
sum by (namespace, job, connection) ((betterdb_correlated_groups_total{pattern="memory_pressure"} unless betterdb_correlated_groups_total{pattern="memory_pressure"} offset 10m) or increase(betterdb_correlated_groups_total{pattern="memory_pressure"}[10m])) > 0
```

**BetterDBAuthAnomaly** - Potential authentication attack

```promql
sum by (namespace, job, connection) ((betterdb_correlated_groups_total{pattern="auth_attack"} unless betterdb_correlated_groups_total{pattern="auth_attack"} offset 5m) or increase(betterdb_correlated_groups_total{pattern="auth_attack"}[5m])) > 0
```

**BetterDBConnectionsRejected** - `maxclients` reached; new clients are being refused

```promql
increase(betterdb_rejected_connections_total[5m]) > 0
```

### Warning Alerts

**BetterDBWarningSpike** - Multiple warning anomalies in short period

```promql
sum by (namespace, job, connection) ((betterdb_anomaly_events_total{severity="warning"} unless betterdb_anomaly_events_total{severity="warning"} offset 5m) or increase(betterdb_anomaly_events_total{severity="warning"}[5m])) > 5
```

**BetterDBConnectionLeak** - Possible connection leak pattern

```promql
sum by (namespace, job, connection) ((betterdb_correlated_groups_total{pattern="connection_leak"} unless betterdb_correlated_groups_total{pattern="connection_leak"} offset 10m) or increase(betterdb_correlated_groups_total{pattern="connection_leak"}[10m])) > 0
for: 5m
```

**BetterDBTrafficBurst** - Traffic burst detected

```promql
sum by (namespace, job, connection) ((betterdb_correlated_groups_total{pattern="traffic_burst"} unless betterdb_correlated_groups_total{pattern="traffic_burst"} offset 5m) or increase(betterdb_correlated_groups_total{pattern="traffic_burst"}[5m])) > 0
```

**BetterDBUnresolvedCriticalAnomalies** - Multiple unresolved critical anomalies

```promql
sum by (namespace, job, instance) (betterdb_anomaly_events_current{severity="critical"}) > 3
for: 10m
```

**BetterDBPersistentAnomalies** - Persistent anomalies over time

```promql
sum by (namespace, job, instance) (betterdb_anomaly_by_severity{severity!="info"}) > 10
for: 30m
```

**BetterDBKeyMemoryGrowth** - A tracked key ballooning in size (requires Pro key analytics; 104857600 = 100 MiB growth over an hour — tune to your workload)

```promql
betterdb_key_memory_bytes - betterdb_key_memory_bytes offset 1h > 104857600
for: 10m
```

> This is a growth rule, matching the name: it compares the latest sample with
> the value one hour earlier, so a short spike that has already receded does not
> fire, and it catches a key that *balloons*, not one that is merely large. (For
> a static "this key is too big" alert instead, compare `betterdb_key_memory_bytes`
> to an absolute threshold, and rename it, e.g. `BetterDBLargeKey`.)
>
> It alerts on `betterdb_key_memory_bytes` (a specific tracked key), not
> `betterdb_key_pattern_max_memory_bytes`: on a keyspace larger than the sample
> the pattern max is the largest key *among the sampled keys of one run*, so each
> run can pick a different key and the value jumps with no real growth.
>
> **Key names reach your alert receivers.** The alert keeps the `key` label and
> renders it in its `summary` and `description` annotations, so Alertmanager
> passes key names to whatever receives it (default PagerDuty details and email
> templates include annotations). If key names can carry user identifiers, do
> both before enabling this rule:
>
> 1. Replace the `key` label with a stable per-key pseudonym in Prometheus
>    `alert_relabel_configs`. **Do not drop the label:** it is the only label
>    that separates alerts for different keys, and without it Alertmanager
>    merges them into one alert, so one growing key can hide another.
>
>    ```yaml
>    alert_relabel_configs:
>      - source_labels: [key]
>        target_label: __tmp_key_hash
>        modulus: 4294967296
>        action: hashmod
>      - source_labels: [key, __tmp_key_hash]
>        regex: '.+;(.+)'          # only alerts that carry a key
>        target_label: key
>        replacement: 'k$1'
>        action: replace
>      - regex: __tmp_key_hash
>        action: labeldrop
>    ```
>
>    `hashmod` is a pseudonym, not encryption: short or guessable key names
>    can be recovered by hashing candidates.
> 2. Remove `{{ $labels.key }}` from the `summary` and `description`. Relabeling
>    does not change annotations, because they are rendered at rule evaluation.
>    Copy the rule into your own rule group without the key in its annotations
>    and do not load the shipped copy. (The Helm chart cannot disable a single
>    shipped rule, and `metrics.prometheusRule.additionalGroups` only appends
>    groups, so with the chart turn `metrics.prometheusRule.enabled` off and load
>    your own PrometheusRule.)

**BetterDBRepeatedFullResyncs** - Replicas keep needing full syncs instead of partial ones

```promql
increase(betterdb_sync_full_total[15m]) > 2
```

### Availability Alerts

Built only on series exported under both `METRICS_EXPORT_PROFILE` values, so they work on every deployment.

**BetterDBConnectionStale** - The monitor cannot reach the instance (no successful `INFO` poll within `PROMETHEUS_STALENESS_MS`)

```promql
betterdb_poll_stale == 1
for: 2m
```

**BetterDBMemoryNearLimit** - Used memory above 90% of `maxmemory` (instances without a limit are excluded)

```promql
betterdb_memory_used_bytes / (betterdb_memory_max_bytes > 0) > 0.9
for: 10m
```

**BetterDBReplicaLinkDown** - A replica lost its link to the primary

```promql
betterdb_master_link_up == 0
for: 1m
```

**BetterDBClusterSlotsFailing** - Hash slots in FAIL state

```promql
betterdb_cluster_slots_fail > 0
for: 1m
```

### Info Alerts

**BetterDBAnomalyDetectionWarming** - Anomaly detection system warming up

```promql
min by (namespace, job, connection) (betterdb_anomaly_buffer_ready) < 1
for: 5m
```

## Grafana Integration

### Import Ready-Made Dashboard

The dashboard pack lives in [`deploy/observability/dashboards/`](https://github.com/BetterDB-inc/monitor/tree/master/deploy/observability/dashboards):

1. Navigate to Grafana → Dashboards → New → Import
2. Upload one of the JSON files
3. Pick your Prometheus from the **Data source** dropdown at the top of the dashboard

On Kubernetes, `metrics.grafanaDashboards.enabled=true` in the Helm chart publishes the whole pack as ConfigMaps for the Grafana sidecar instead. See [deploy/observability/README.md](https://github.com/BetterDB-inc/monitor/blob/master/deploy/observability/README.md) for the dashboard variables.

### Creating Custom Dashboards

**Recommended Panels**:

1. **Anomaly Overview** - Gauge showing unresolved critical anomalies
2. **Anomaly Timeline** - Graph of `rate(betterdb_anomaly_events_total[5m])` by severity
3. **Pattern Detection** - Bar chart of `betterdb_correlated_groups_by_pattern`
4. **Memory Usage** - Graph showing `betterdb_memory_used_bytes` vs `betterdb_memory_max_bytes`
5. **Cache Hit Rate** - Graph showing cache hit rate percentage
6. **Connection Trends** - Graph of `betterdb_client_connections_current` and peak
7. **Slow Query Patterns** - Table showing top patterns from `betterdb_slowlog_pattern_*`
8. **Buffer Readiness** - Heatmap of `betterdb_anomaly_buffer_ready` by metric type

### Example Panel Query (Memory Usage)

```json
{
  "expr": "betterdb_memory_used_bytes",
  "legendFormat": "Used Memory",
  "refId": "A"
},
{
  "expr": "betterdb_memory_max_bytes",
  "legendFormat": "Max Memory",
  "refId": "B"
}
```

## Configuration

### Metrics Update Interval

The anomaly detection Prometheus summary is updated every 30 seconds by default. Configure via:

```bash
ANOMALY_PROMETHEUS_INTERVAL_MS=30000
```

Or update at runtime via the `/settings` API endpoint:

> **Note**: API calls need a signed-in session when user control is enabled — see [Authenticating API Requests](configuration.md#authenticating-api-requests).

```bash
curl -b cookies.txt -c cookies.txt -X PUT http://localhost:3001/api/settings \
  -H "Content-Type: application/json" \
  -d '{"anomalyPrometheusIntervalMs": 15000}'
```

### Authentication

By default the endpoint is open and unauthenticated, matching every scrape example above.

- `PROMETHEUS_METRICS_ENABLED` — set to `false` to return 404 from `/api/prometheus/metrics`; the OTLP mirror keeps exporting regardless.
- `PROMETHEUS_METRICS_TOKEN` — when set, a scrape must send `Authorization: Bearer <token>`; a missing or wrong token returns 401.
- `PROMETHEUS_METRICS_PUBLIC_TOKEN` — optional second accepted token intended for publication (e.g. a shared demo credential). Either token authorizes a scrape; note that configuring *only* this token also switches a previously open endpoint to bearer-required.

In `CLOUD_MODE`, `PROMETHEUS_METRICS_TOKEN` is required whenever the endpoint is enabled: startup fails validation if it's unset, and an enabled endpoint with no token configured answers 401 at request time.

### Cardinality Management

High-cardinality labels can impact Prometheus performance. See [Cardinality Contract](#cardinality-contract) for the full series budget and its worst cases. Monitor these metrics:

- `betterdb_client_connections_by_name` - Scales with unique client names
- `betterdb_client_connections_by_user` - Scales with unique usernames
- `betterdb_cluster_slot_*` - Limited to the top `METRICS_SLOT_STATS_TOP_N` slots by key count (default 100; `0` disables the call entirely). A slot that leaves the top N is removed rather than reported as 0, so a cluster connection exports at most 4 × N slot series.

If cardinality becomes an issue, consider:

- Setting `METRICS_EXPORT_PROFILE=vitals` for a fixed, bounded series budget per connection regardless of key count, database count, or cluster size
- Aggregating client names using `relabel_configs` in Prometheus
- Filtering specific labels using `metric_relabel_configs`
- Lowering `CLIENT_ANALYTICS_WINDOW_MS`, since the client name and user label values come from that window

## Troubleshooting

### Missing Metrics

**COMMANDLOG metrics not appearing?**

- Check Valkey version: Requires Valkey 8.1+
- Verify connection: Ensure BetterDB is connected to Valkey (not Redis)

**Cluster slot metrics not appearing?**

- Check Valkey version: Requires Valkey 8.0+
- Verify cluster mode: Ensure the instance is in cluster mode

**Anomaly metrics showing zeros?**

- Wait for warmup: Anomaly detection requires 30 samples (30 seconds at 1s poll rate)
- Check buffer readiness: Query `betterdb_anomaly_buffer_ready`

**Getting a 401 Unauthorized?**

- The token is missing or wrong: send `Authorization: Bearer <PROMETHEUS_METRICS_TOKEN>`

**Getting a 404 Not Found?**

- The endpoint is disabled: `PROMETHEUS_METRICS_ENABLED` is set to `false`

### High Scrape Duration

If `/api/prometheus/metrics` takes >1s to respond:

- Reduce slowlog analysis sample size (default: 128 entries)
- Reduce `METRICS_SLOT_STATS_TOP_N` (default: 100 slots; `0` disables the call)
- Increase scrape timeout in Prometheus config
- Check if database is responding slowly

### Stale Metrics

If metrics appear outdated:

- Verify BetterDB Monitor is running: Check `betterdb_process_start_time_seconds`
- Check database connectivity: Review `/health` endpoint
- Verify polling services: Check `betterdb_polls_total` is incrementing
