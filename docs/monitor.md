---
title: MONITOR Capture Sessions
nav_order: 9
---

# MONITOR Capture Sessions

On-demand command capture for Valkey and Redis. MONITOR opens a dedicated
connection to the target instance, streams every command in real time,
and persists the result as a *capture session* you can replay, filter,
diff, and export.

## Quick start

1. Open `/monitor` in the BetterDB UI.
2. Click **Start session** → review the pre-flight panel (provider
   warnings, ACL, throughput estimate) → confirm the duration and caps.
3. The session opens with a live tail. The capture writes to disk in the
   background; close the tab and come back any time — the session keeps
   running until the duration cap, byte cap, line cap, or a manual stop.
4. When the session finishes, the detail page surfaces filters, export
   (JSON / CSV), a four-axis cross-reference against connection history
   plus INFO counter deltas for the capture window, and (Pro+) a capture-vs-capture diff.

## Tiers and feature gating

| Capability | Community | Pro | Enterprise |
| --- | :---: | :---: | :---: |
| Manual capture sessions, live tail, filters, export | ✓ | ✓ | ✓ |
| Cross-reference vs connection history | ✓ | ✓ | ✓ |
| `monitor.session.*` webhooks (`started` / `completed` / `truncated` / `skipped`) | ✓ | ✓ | ✓ |
| Anomaly-triggered captures (`/monitor/triggers`) | — | ✓ | ✓ |
| `monitor.trigger.created` webhook | — | ✓ | ✓ |
| Scheduled captures, interval + cron (`/monitor/schedules`) | — | ✓ | ✓ |
| Capture-vs-capture diff | — | ✓ | ✓ |

Pro+ tabs and row actions are hidden for Community-tier licenses; the
underlying API endpoints return `402` for the same requests.

## Pre-flight panel

The start modal computes a server-side pre-flight before the capture
opens. Surface findings:

- **Provider banner** — managed providers (ElastiCache, Memorystore,
  Redis Cloud, Upstash) get an amber banner with provider-specific
  restrictions and a link to the vendor's restricted-commands docs. Self-
  hosted instances stay quiet.
- **ACL banner** — when the connection user is missing `+monitor`, an
  `ACL SETUSER` snippet is rendered with a copy-to-clipboard button.
- **Health gate** — memory pressure, recent OOM events, active failover,
  an unhealthy replica link, and replication lag. A link is unhealthy
  when a primary's replica is not online or has stopped acking, or when
  a replica's own link to its primary is down, syncing or stale. This
  means a normal resync also blocks until it finishes. Lag starts as the
  gap between the primary offset and each replica's last ack. A gap
  under the limit is reported as is and needs no wait. A gap at or above
  the limit may only be writes in flight, so the gate polls for up to
  2.5 s until that replica acks again and compares the new ack with the
  primary offset from the same read. A replica that drops or never acks
  keeps its first gap. Lag or link state with nothing to measure, such
  as lag on a replica with no replicas of its own, or that can't be
  read, shows as n/a and does not block. This panel doesn't wait for
  that ack, so it shows a gap at or above the limit with "Replica may
  be behind", and only a triggered or scheduled capture confirms it.
  The gate only blocks
  anomaly-triggered and scheduled captures; manual sessions surface the
  report as a warning.
- **Throughput estimate** — projected lines and bytes for the requested
  duration based on the live ops/sec.

## Triggers (Pro+)

A trigger fires a capture automatically the next time a matching
anomaly recurs on a connection.

- Create from `/anomalies` ("Capture next" row action) or via
  `POST /api/monitor/triggers`.
- One configured trigger per `(connection, metric, anomaly)` triple.
- Auto-clears 24 hours after creation if it never matches.
- If the connection already has an active capture when the trigger
  fires, the trigger queues and re-tries on the next poll.
- If the gate can't be read or the connection is away, for example
  while an agent reconnects, the trigger also queues and re-tries until
  it expires.
- Health-gate denial moves the trigger to `skipped` with the gate's
  reason recorded; a `monitor.session.skipped` webhook fires.
- A successful match dispatches a `monitor.session.started` event;
  on close the usual `completed` / `truncated` follow-ups dispatch.

## Scheduled captures (Pro+)

Recurring captures driven by either a fixed interval or a cron
expression.

- **Interval picker** (default UI): minimum 10 seconds, maximum 24 h.
- **Advanced toggle**: standard 5- or 6-field cron expression,
  validated server-side.
- The single-active-session-per-instance rule still applies — a tick
  that lands on a busy connection records `lastSkipReason:
  session_already_active` and moves on.
- Tick respects the same health gate as triggers.

`POST /api/monitor/schedules`, `GET /api/monitor/schedules`,
`DELETE /api/monitor/schedules/:id`. Disabled rows older than the
retention cutoff are pruned by the data-retention sweep.

## If the API restarts during a capture

A capture runs inside the API process, so a restart, crash or out-of-memory kill ends it without a final write. With SQLite or in-memory storage, the API marks every capture it left `running` as `failed` with `terminationReason: api_restart` on startup. `endedAt` is the time of the last stored chunk (or the restart time when nothing was stored), byte and line counts are rebuilt from the stored chunks, and the captured data stays available.

With PostgreSQL or Turso storage the startup pass is off by default, since several API instances may share the database (see `MONITOR_CAPTURE_RECONCILE_ON_STARTUP` in [Configuration](configuration.md)). On every storage type a background sweep fails, once a minute, `running` sessions older than 17 minutes (the 15-minute maximum plus 2 minutes) that this process does not own, with `terminationReason: stale`. `failed` sessions send no `monitor.session.completed` or `monitor.session.truncated` webhook.

The sweep assumes every API instance enforces the 15-minute maximum and that instance clocks agree within 2 minutes. During a rolling upgrade from a version without the limit, a longer capture still running on an old instance is marked `stale` after 17 minutes; if it then finishes normally, its final status overwrites `failed`.

Capture length and size are bounded: `durationMs` must be an integer from 500 ms to 15 minutes, and `byteCap` / `lineCap` must be positive integers at most `MONITOR_MAX_BYTE_CAP` / `MONITOR_MAX_LINE_CAP`. Out-of-range values answer `400`.

## Top keys of a capture

The cross-reference result also carries `topKeys`: the 10 keys with the
most commands in the capture, each with its command count and its share
of the commands that have a key. It does not depend on the baseline. The
session page shows it as **Top keys in this capture**.

The first argument of a command counts as its key. `MGET a b c` counts
`a` only, an `EVAL` counts its script text, and a command without a key,
such as `CLUSTER NODES`, counts its first word.

On a cluster, a capture runs on one node: the one picked in the start
dialog, or `targetNodeId` in `POST /api/monitor/sessions`. To find the
keys behind a hot shard, start it on the hot primary; see
[`hot_shard`](anomaly-detection.md#hot_shard).

## Capture-vs-capture diff (Pro+)

`GET /api/monitor/sessions/:id/diff?vs=:otherId` reuses the cross-
reference engine with another capture as the baseline source. The
session detail page exposes this via the **Compare with another
capture** card — pick any other completed capture on the same
connection and the four-section panel populates with the new shapes
and hot-key delta. Slowlog regressions and the audit-entry count are
scoped to connection history and stay empty in this mode; INFO counter
deltas are shown for both captures side by side.

## Session-boundary INFO counters

Every capture that opens MONITOR samples `INFO` on each captured node twice.
Each node's start sample is taken immediately before its own MONITOR open, and
its end sample immediately after its own stop (so the probe itself is never
captured), so each node's window matches its captured traffic. If MONITOR fails
to open, only the start sample is taken and the node is reported with no end
sample. Each sample is one default `INFO` command, which carries both the
`# Stats` counters and `# Server` `run_id` / `uptime_in_seconds`. The
cross-reference panel shows the difference for 16 monotonic counters —
commands processed, connections received/rejected, keyspace hits/misses,
expired and evicted keys, network bytes in, error replies, ACL denials
(auth / command / key / channel) and full/partial resyncs — plus
commands/sec and the keyspace hit ratio over the window. Fan-out captures
sum across primaries; commands/sec is the sum of each node's own rate
(its delta over its own span).

- Each sample has a 2 s budget and fails open: a slow or unreachable node
  never fails the capture and is reported as not measured. In a fan-out
  capture each node is sampled and then opened independently and in parallel,
  so a slow node does not delay the others. Each node's writer starts right
  after its own open, so a hung node never leaves another node's MONITOR
  without a reader. The session row is created before any sampling. The end
  probe is additionally bounded by the writer (3 s).
- The MONITOR open is bounded at 8 s, inside the 10 s start-step bound. A
  node that does not answer fails the capture (or, in a fan-out, that node's
  segment) with `monitor_open_failed: MONITOR open timed out after 8000 ms`,
  the duplicate connection is closed, and the connection is free again
  for new starts, schedules, triggers and stops.
- A node is measured only when at least one counter appears in both of its
  samples. A node with no parsable `# Stats` (a proxy, restricted `INFO`) is
  not measured, so coverage is `partial` or `unavailable`, never `complete`.
- Restarts and stat resets: a node whose `run_id` changed, or whose
  `uptime_in_seconds` ended lower than its start uptime plus the elapsed
  capture time, restarted during the window. Uptime is compared against the
  elapsed capture time, so a restart is detected even when the node's uptime at
  the end is higher than at the start. A node where
  any counter went backwards ran `CONFIG RESETSTAT`. Either way the whole
  node is excluded from every sum and from the hit ratio, and it is named
  with the reason. A `CONFIG RESETSTAT` after which every counter climbs back
  past its start value is not visible in `INFO` and cannot be detected.
- Coverage is `complete`, `partial` (a node is missing a sample, or restarted
  or reset its stats while at least one other node is measured, or a counter
  is reported by only some nodes — e.g. `total_error_replies` during a rolling
  upgrade from before Redis 6.2 — listed in `incompleteCounters`), or
  `unavailable` (no node could be measured: none has both samples, or every
  node that has them restarted or reset its stats during the capture).
- Any session row still `running` reports `pending: "capture_running"`; the
  values appear when it ends. This holds on every API instance, including one
  that shares the database but is not running the capture. A row the capture
  reconciler marked `failed` as orphaned (`terminationReason` `api_restart` or
  `stale`) reports `pending: "capture_interrupted"`: it never got an end
  sample.
- `aclDeltas.counters.aclAccessDeniedAuthDelta` / `rejectedConnectionsDelta`
  in the API response are populated from the same samples.
- Self-measurement: each node's window includes the capture's own footprint.
  That is the start `INFO`, the MONITOR connection's handshake (`AUTH` when
  configured, the client's ready-check `INFO`, `SELECT` / `CLIENT SETNAME`
  when configured) and `MONITOR` itself, so a few commands and 1 connection.
  Other BetterDB polling of the same node during the window is counted too.
  Outbound network bytes are not tracked because the server counts the
  MONITOR stream itself in `total_net_output_bytes`.
- Counters a server version does not report are shown as `—`, never as 0.
- Stopping a capture while it is still starting (row created, MONITOR not
  open yet) waits for the start to finish and then stops it. A stop requested
  while MONITOR is still opening returns after at most 5 s; the capture stops
  as soon as the open completes.
  In that case `DELETE /api/monitor/sessions/:id` returns **202** with
  `{ ...session, stopPending: true }` (the open settles within 10 s), and the
  UI keeps showing "Stopping…" until the session leaves `running`.
- While a capture is starting, a second start on the same connection is
  rejected with `409 Conflict`. Scheduled captures treat the connection as busy
  and skip (recorded in `lastSkipReason`); triggered captures are queued and
  retried, as described above.

## Value redaction

Set `MONITOR_REDACT_VALUES=true` on the API to scrub value-position
arguments from well-known write commands before the line is persisted
or streamed to the live tail. Coverage is the common write surface
(`SET` / `HSET` / `MSET` / `LPUSH` / `SADD` / `PUBLISH` / ...). Keys,
verbs, and structural fields stay visible so cross-reference and shape
analytics still work. Complex grammars (`XADD`, `ZADD`, `BITFIELD`,
`BITOP`) are intentionally not scrubbed — leave the toggle off when
those payloads are sensitive.

## Data retention

Capture rows follow the standard retention policy: BetterDB Cloud
prunes them at the tier window (community 7 d, Pro 90 d, enterprise
365 d); self-hosted installs keep them indefinitely unless a retention
window is configured (see the Data Retention section in
configuration.md), in which case the daily sweep prunes at the
operator's window. Sessions and chunks are
pruned by `ended_at` / `last_ts`; triggers are only pruned in terminal
states (`fired` / `skipped` / `expired` / `cancelled`); schedules are
only pruned when `disabled`. Configured triggers and enabled schedules
are never aged out.

## REST surface

Manual lifecycle:

- `POST /api/monitor/sessions/preflight`
- `POST /api/monitor/sessions`
- `GET  /api/monitor/sessions[?connectionId=&limit=&offset=]`
- `GET  /api/monitor/sessions/:id`
- `DELETE /api/monitor/sessions/:id`
- `GET  /api/monitor/sessions/:id/cross-reference?baseline=<6h|24h|7d|same-hour-last-week>`
  Response includes `counterDeltas` (and `baselineCounterDeltas` on the capture diff).
- `GET  /api/monitor/sessions/:id/export?format=<json|csv>&command=&client=&key=&afterTs=&beforeTs=`

Pro+:

- `POST/GET /api/monitor/triggers`, `DELETE /api/monitor/triggers/:id`
- `POST/GET /api/monitor/schedules`, `DELETE /api/monitor/schedules/:id`
- `GET /api/monitor/sessions/:id/diff?vs=:otherId`

WebSocket live tail: `/monitor/ws?sessionId=<id>` (rejected on the
demo host).

## Configuration

| Env | Default | Purpose |
| --- | --- | --- |
| `MONITOR_DEFAULT_BYTE_CAP` | 50 MB (community) | Maximum bytes captured per session before truncation |
| `MONITOR_DEFAULT_LINE_CAP` | 5 000 000 (community) | Maximum lines captured per session |
| `MONITOR_REDACT_VALUES` | off | Scrub value-position args of write commands at the source |
| `MONITOR_PROVIDER_OVERRIDE` | off | Test-only override for the pre-flight provider detector |
| `MONITOR_RECENT_OOM_WINDOW_MS` | 5 min | Health-gate window for recent OOM-correlated anomalies |
| `MONITOR_RECENT_FAILOVER_WINDOW_MS` | 2 min | Health-gate window for replication-role changes |
| `MONITOR_MEMORY_PCT_THRESHOLD` | 85 | Health-gate limit on `used_memory` as a percentage of `maxmemory` |
| `MONITOR_REPLICATION_LAG_BYTES` | 10 MB | Health-gate limit on how far the furthest-behind replica's acked offset is from the primary offset |
| `MONITOR_REPLICA_IO_STALE_SEC` | 30 s | Health-gate limit on `master_last_io_seconds_ago` on a replica and on each replica's `lag` on a primary; a link is unhealthy when the value is strictly greater, so keep this comfortably above `repl-ping-replica-period` |
