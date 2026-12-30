---
title: Webhooks
nav_order: 6
---

# Webhook Notifications

BetterDB can send HTTP POST requests to your endpoints when monitoring events occur. Webhooks provide real-time notifications for critical events, enabling integration with external alerting systems, incident management platforms, and custom automation workflows.

## Table of Contents

- [Quick Start](#quick-start)
- [Event Types](#event-types)
- [Payload Format](#payload-format)
- [Signature Verification](#signature-verification)
- [Retry Policy](#retry-policy)
- [Per-Webhook Configuration](#per-webhook-configuration)
- [Rate Limiting & Hysteresis](#rate-limiting--hysteresis)
- [API Reference](#api-reference)
- [Receivers on a Private Network](#receivers-on-a-private-network)
- [Automatic Disabling](#automatic-disabling)
- [Troubleshooting](#troubleshooting)

## Quick Start

### Via Web UI

Only admins can open the Webhooks page.

A webhook belongs to the connection selected in the connection selector when you create it. It receives that connection's events. Some events also reach the webhooks of other connections:

- [`cluster.failover`](#clusterfailover-pro), [`scale.recommended`](#scalerecommended-pro), [`scale.recommendation_cleared`](#scalerecommendation_cleared-pro) and the [`anomaly.detected`](#anomalydetected-pro) alerts raised for a whole cluster go to the webhooks of every connection of the cluster.
- Spikes on most nodes of a cluster or Sentinel group are grouped into one finding. Its `anomaly.detected` event, and its `connection.spike` or `latency.spike` event, go to the webhooks of the affected nodes (see [Spikes on most of a cluster](anomaly-detection.md#spikes-on-most-of-a-cluster)).

You need a connection to create a webhook. Through the API, a webhook created without the `X-Connection-Id` header goes to the default connection. Creating one fails with 400 when there is no default connection or the header names an unknown connection. When an older release added connections, it moved existing webhooks to the default connection. A webhook with no connection could only be created afterwards by an older release, on a database whose webhooks table predates connections, while no default connection existed. It receives the events of every connection. A Sentinel's or cluster's node connections and replicas you added are connections of their own: create a webhook for each one you want alerts from.

1. Open **Webhooks** in the sidebar (`/webhooks`).
2. Click **Create Webhook**.
3. Fill in **Name \*** and **URL \*** (for example `https://api.example.com/webhooks/betterdb`).
4. Pick a **Payload format**. When the URL belongs to Slack, Discord, PagerDuty, Microsoft Teams or Google Chat, the form offers the matching format (see [Payload Format](#payload-format)).
5. For **PagerDuty (Events API v2)**, also fill in **Integration key \***.
6. (Optional) Fill in **Secret (optional)** for HMAC signature verification.
7. Leave **Enable webhook** checked to start sending at once.
8. Select at least one event under **Events to Subscribe \***. Events above your license tier are locked.
9. (Optional) Add **Custom Headers**, change the **Retry Policy**, or open **Advanced Configuration** for **Delivery Settings**, **Alert Settings** and, when you subscribe to a threshold event, **Alert Thresholds**.
10. Click **Create Webhook** to save it.
11. In the webhook list, click **Test** on the new webhook to send a test event and check the result.

### Via API

```bash
curl -b cookies.txt -c cookies.txt -X POST http://localhost:3001/api/webhooks \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Production Alerts",
    "url": "https://api.example.com/webhooks/betterdb",
    "secret": "your-secret-key",
    "events": ["instance.down", "instance.up", "memory.critical"],
    "enabled": true
  }'
```

## Event Types

BetterDB webhooks are tiered by license level. Each tier includes events from lower tiers.

### Community Tier (Free)

All self-hosted BetterDB installations have access to these events:

| Event | Description | Trigger Condition |
|-------|-------------|-------------------|
| `instance.down` | Database unreachable | Connection/ping failure detected |
| `instance.up` | Database recovered | Connection restored after failure |
| `memory.critical` | Memory usage critical | Memory exceeds 90% of maxmemory |
| `connection.critical` | Connection limit critical | Connections exceed 90% of maxclients |
| `client.blocked` | Authentication failure | ACL log entry with reason `auth` |
| `writes.rejected` | Server is refusing writes | BGSAVE or AOF write failed, or `errorstat_MISCONF` / `OOM` / `READONLY` / `NOREPLICAS` rose since the last poll |
| `writes.recovered` | Server accepts writes again | No new write-rejection errors for 60s, memory below maxmemory for OOM, and persistence reported ok for BGSAVE/AOF causes |
| `monitor.session.started` | MONITOR capture started | A [MONITOR capture](monitor.md) session started, whether started by hand, by an anomaly trigger or by a schedule |
| `monitor.session.completed` | MONITOR capture finished | A capture session ended at its duration cap, was stopped, or ended because the MONITOR connection closed without an error (`terminationReason: source_ended`). A capture that failed sends no event |
| `monitor.session.truncated` | MONITOR capture cut short | A capture session ended because it reached its byte cap or line cap. In a capture over several nodes, one truncated node makes the session truncated, unless another node failed |
| `monitor.session.skipped` | Triggered capture skipped | An anomaly trigger matched but the health gate refused the capture. The payload has the gate's `reason` |

### Pro Tier

Advanced monitoring events for anomaly detection and performance tracking:

| Event | Description | Trigger Condition |
|-------|-------------|-------------------|
| `slowlog.threshold` | Slow query detected | New slow log entries in the last 5 minutes reach the configured threshold |
| `replication.lag` | Replication lag detected | Replica lag exceeds the webhook's `replicationLagSeconds` threshold (default 10s) |
| `replication.divergence` | Replica falling behind | A replica's byte gap to the primary keeps growing, stays far behind, or stops draining |
| `replication.recovered` | Replica divergence closed | A diverged replica is back under the alert thresholds, or a divergence left open by a restart was resolved |
| `cluster.failover` | Cluster failover occurred | Cluster state changes, new slot failures, or a replica is promoted. See [cluster.failover](#clusterfailover-pro) |
| `cluster.bus.corruption` | Cluster bus message corrupted | `cluster_stats_messages_crc_mismatch` in `CLUSTER INFO` rose since the last poll, so the cluster bus rejected a message that failed its CRC check. Any increase fires. The first reading only sets the starting value. Valkey reports the counter only on builds with the check and `cluster-crc-enabled` on |
| `cluster.demoted.writes` | Demoted node still serving | Within 60s of a failover, a node the cluster demoted still reports `role:master` on two reads at least one poll interval apart, and it served write commands (`critical`), or served traffic while its write counts could not be read (`warning`). Sent once per demotion |
| `anomaly.detected` | Anomaly detected | Z-score analysis detects unusual patterns. Sent when the event is first saved, so it waits for storage if a save has to be retried. `command_p99`, `retry_amplification`, `replication_divergence` and `placement_action` are excluded; they send `latency.regression.detected`, `retry_amplification.detected`, `replication.divergence` and `placement.action.started` instead. `placement_rollback` sends none |
| `anomaly.sequence.detected` | Anomaly sequence matched | A sequence rule matched inside an incident. Sent once when the match is recorded; nothing is sent on recovery. A compound rule that replaces an earlier match sends a second alert with the more severe diagnosis |
| `latency.spike` | Latency spike detected | Anomaly detection finds an `ops_per_sec` drop. Fewer operations per second is read as higher latency per operation |
| `connection.spike` | Connection spike detected | Anomaly detection finds a `connections` spike |
| `metric_forecast.limit` | Metric forecast near its ceiling | A forecast metric (`opsPerSec`, `usedMemory`, `cpuTotal` or `memFragmentation`) is projected to reach its ceiling sooner than its alert threshold. Only `opsPerSec` needs a ceiling you set: without one, `usedMemory` uses `maxmemory`, `cpuTotal` 100 and `memFragmentation` 1.5. When `maxmemory` is 0 (no limit) and you set no ceiling, `usedMemory` has no ceiling and never alerts. Uses [hysteresis](#rate-limiting--hysteresis) |
| `cve.critical_detected` | New critical CVEs | CVE scan finds new critical findings vs previous scan |
| `scaling_readiness.low` | Scaling readiness low | Scaling readiness score dropped to or below the connection's alert threshold |
| `kv_cache.hit_rate_low` | KV cache hit rate low | An LMCache engine's token hit rate over the last 15 minutes dropped to or below the connection's threshold |
| `kv_cache.eviction_risk` | KV cache eviction risk | LMCache keys cannot be evicted under a `volatile-*` policy, or Valkey is evicting while LMCache holds most of its memory |
| `failover.started` | Node demoted | The role in a connection's `INFO` changed from `master` to replica since the last poll |
| `failover.completed` | Node promoted | The role in a connection's `INFO` changed from replica to `master` since the last poll |
| `data.loss.detected` | Data loss detected | A primary came back from a restart with an empty dataset (`primary_restarted_empty`), or a replica's replication ID changed and its key count fell to 10% or less of the previous read (`replica_wiped`). Not checked while the server is still loading its dataset |
| `latency.regression.detected` | Command latency regression | A command's P99 latency rose after a server version change (`upgrade_regression`) or stays above its baseline (`sustained_degradation`). See [latency.regression.detected](#latencyregressiondetected-pro) |
| `inference.sla.breach` | Vector search SLA breached | The `FT.SEARCH` P99 of an index with an SLA set went above its threshold. Sent again every 10 minutes while the breach lasts, and at once for a new breach after the P99 was back at or under the threshold |
| `monitor.trigger.created` | Capture trigger created | An [anomaly-triggered MONITOR capture](monitor.md) was created |
| `retry_amplification.detected` | Retry amplification detected | Load per client keeps rising, or steps up and holds, together with error replies or connection churn while the client count stays flat |
| `placement.action.proposed` | Slot move proposed | A cluster in Approve mode proposes a slot move for an admin to approve |
| `placement.action.started` | Slot move started | The first step of a slot move started from this monitor is sent |
| `placement.action.completed` | Slot move verified | A finished slot move was measured: it helped, did not help as projected, could not be judged, or made things worse and was kept |
| `placement.action.rolled_back` | Slot move rolled back | The rollback of a slot move ended, or the guard stopped a slot move |
| `placement.action.stopped` | Slot move stopped before it finished | A slot move that raised its `placement_action` event failed, was cancelled by an admin or expired with some of its steps not done, so some of its slots may not have moved |
| `placement.mode.changed` | Placement mode changed | An admin changed the placement mode of a cluster or paused it in Auto, Auto paused itself, or the monitor dropped Auto to Approve |
| `action.auto.dropped` | Auto dropped for a kind of action | The monitor set a kind of action on the Actions page from Auto back to Approve |
| `scale.recommended` | Scaling recommended | A cluster's [scaling recommendation](scaling-recommendation) to add shards or remove one opened, or its target shard count moved past any target it had |
| `scale.recommendation_cleared` | Scaling recommendation cleared | A scaling recommendation cleared after 24 measured hours in which it no longer held, was acted on, was turned off, gave way to scale out, or, for scale in, was no longer safe |

### Enterprise Tier

Compliance and audit events for regulated environments:

| Event | Description | Trigger Condition |
|-------|-------------|-------------------|
| `compliance.alert` | Compliance policy violation | Memory high with noeviction policy (data loss risk) |
| `audit.policy.violation` | ACL policy violation | New ACL log entry with reason `command` or `key` |
| `acl.violation` | ACL access violation | New ACL log entry with reason `auth`, `command` or `key` |
| `acl.modified` | ACL configuration changed | User added/removed or permissions changed |
| `config.changed` | Database configuration changed | A value in `CONFIG GET *` differs from the previous poll |
| `cve.kev_detected` | New KEV-exploited CVEs | CVE scan finds new CISA KEV findings vs previous scan |

## Payload Format

Set `payloadFormat` per webhook (`generic` default, `slack`, `discord`,
`pagerduty`, `teams`, or `google_chat`).
`generic` sends the raw BetterDB event JSON below; `slack` sends Block Kit
blocks, `discord` an embed, `teams` an Adaptive Card and `google_chat` a
`cardsV2` card with the same fields
(instance, metric, value/baseline, node, link back to `/anomalies` or
`/dashboard`).
For `anomaly.detected` and `anomaly.sequence.detected` the link opens the
incident that holds the event. A `message` too long for the title is shown in
full below it.
`pagerduty` sends a PagerDuty Events API v2 event (see
[PagerDuty](#pagerduty) below).
HMAC headers are still sent for all formats; Slack, Discord, Teams, Google
Chat and PagerDuty ignore them.

The six formats, their label in the **Payload format** list, and where to get
the receiver URL (each one has a full example under
[Integration Examples](#integration-examples)):

| `payloadFormat` | Form label | Receiver URL | Suggested when the URL |
|-----------------|------------|--------------|------------------------|
| `generic` | Generic JSON | Your own endpoint | Never; this is the default |
| `slack` | Slack (Block Kit) | Create a Slack app, enable **Incoming Webhooks** and add one to a channel | Has the host `hooks.slack.com` |
| `discord` | Discord (embed) | **Channel Settings → Integrations → Webhooks → New Webhook** | Is on `discord.com` or `discordapp.com` (or a subdomain) with a path that starts with `/api/webhooks/` |
| `pagerduty` | PagerDuty (Events API v2) | `https://events.pagerduty.com/v2/enqueue`, or `https://events.eu.pagerduty.com/v2/enqueue` for an EU account, plus the integration key | Is `https://` on `events.pagerduty.com` or `events.eu.pagerduty.com` |
| `teams` | Microsoft Teams (Workflows) | In the channel, **⋯ → Workflows → Post to a channel when a webhook request is received** | Is on a host ending in `.logic.azure.com` or `.api.powerplatform.com` with `/workflows/` in the path, or on a host ending in `.webhook.office.com` |
| `google_chat` | Google Chat (card) | In the space, **Apps & integrations → Webhooks → Add webhook** | Has the host `chat.googleapis.com` and a path that starts with `/v1/spaces/` |

When the URL you enter matches a format other than the selected one, the form
shows "This looks like a ... URL." with a **Use ... format** link. The format
changes only when you click the link. The API does not guess: a webhook created
without `payloadFormat` is `generic`.

**PagerDuty integration key.** Choosing **PagerDuty (Events API v2)** fills in
`https://events.pagerduty.com/v2/enqueue` when the URL is empty or belongs to
Slack, Discord, Teams or Google Chat, and adds the **Integration key \*** field.
Copy the key from **PagerDuty service → Integrations → Events API v2 →
Integration Key**. In the API the field is `routingKey`. It is required for the
`pagerduty` format and must be 32 letters and digits; otherwise the request
fails with `400`. A webhook on PagerDuty's own hosts must use `https://`. A URL
on another host, such as your own relay, is kept, and the form warns that the
key is sent to it. Switching away from PagerDuty in the form clears the
PagerDuty URL and the key.

**PagerDuty auto-resolve.** PagerDuty resolves an incident when the event that
closes it arrives:

| Opens the incident | Resolves it |
|--------------------|-------------|
| `instance.down` | `instance.up` |
| `writes.rejected` | `writes.recovered` |
| `failover.started` | `failover.completed` |
| `replication.divergence` | `replication.recovered` |
| `scale.recommended` | `scale.recommendation_cleared` |

Subscribe to both events of a pair. When a PagerDuty webhook subscribes to an
opening event without its closing event, the form warns "Also subscribe to ...
so PagerDuty resolves these incidents automatically." See
[PagerDuty](#pagerduty) for keys, severities and the incidents you have to
resolve by hand.

The "View in BetterDB" button (Slack) / embed link (Discord) points at your
`FRONTEND_URL` (e.g. `https://monitor.example.com`). When `FRONTEND_URL` is
unset, messages render without the link — everything else is unchanged.
For `anomaly.detected` and `anomaly.sequence.detected` the link opens the
incident that holds the event, looked up again each time it is opened, so it
keeps working when the incident is regrouped.

```jsonc
// generic (default)
{ "id": "...", "event": "anomaly.detected", "timestamp": 1706457600000,
  "instance": { "host": "valkey.example.com", "port": 6379 },
  "data": { "metricType": "latency", "value": 42, "baseline": 10 } }
```

A `memory.critical` event renders exactly as follows
(`FRONTEND_URL=https://monitor.example.com`):

```jsonc
// slack (payloadFormat: "slack") — Block Kit
{
  "text": "Memory usage critical: 92.5% (threshold: 90%)",
  "blocks": [
    {
      "type": "section",
      "text": {
        "type": "mrkdwn",
        "text": "*Memory usage critical: 92.5% (threshold: 90%)*"
      }
    },
    {
      "type": "section",
      "fields": [
        { "type": "mrkdwn", "text": "*Event:*\nmemory.critical" },
        { "type": "mrkdwn", "text": "*Instance:*\nvalkey.example.com:6379" },
        { "type": "mrkdwn", "text": "*Metric:*\nmemory_used_percent" },
        { "type": "mrkdwn", "text": "*Value / baseline:*\n92.5 / 90" }
      ]
    },
    {
      "type": "context",
      "elements": [
        { "type": "mrkdwn", "text": "<!date^1706457600^{date_short} {time}|alert time>" }
      ]
    },
    {
      "type": "actions",
      "elements": [
        {
          "type": "button",
          "text": { "type": "plain_text", "text": "View in BetterDB" },
          "url": "https://monitor.example.com/dashboard"
        }
      ]
    }
  ]
}
```

```jsonc
// discord (payloadFormat: "discord") — embed
{
  "content": "Memory usage critical: 92.5% (threshold: 90%)",
  "embeds": [
    {
      "title": "Memory usage critical: 92.5% (threshold: 90%)",
      "color": 4088797,
      "fields": [
        { "name": "Event", "value": "memory.critical", "inline": true },
        { "name": "Instance", "value": "valkey.example.com:6379", "inline": true },
        { "name": "Metric", "value": "memory_used_percent", "inline": true },
        { "name": "Value / baseline", "value": "92.5 / 90", "inline": true }
      ],
      "timestamp": "2024-01-28T16:00:00.000Z",
      "url": "https://monitor.example.com/dashboard",
      "footer": { "text": "BetterDB Monitor" }
    }
  ]
}
```

Use `POST /webhooks/:id/test` to preview: the response includes
`payloadFormat` and the exact `renderedPayload` that would be sent —
including on failure, so you can see what a failing Slack/Discord hook
would have received.

All webhooks send JSON payloads with this structure:

```jsonc
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "event": "instance.down",
  "timestamp": 1706457600000,
  "instance": {
    "host": "valkey.example.com",
    "port": 6379
  },
  "data": {
    // Event-specific payload (see below)
  }
}
```

### HTTP Headers

BetterDB sends these headers with every webhook request:

```
Content-Type: application/json
User-Agent: BetterDB-Monitor/1.0
X-Webhook-Signature: <hmac-sha256-signature>
X-Webhook-Timestamp: <unix-timestamp-ms>
X-Webhook-Id: <webhook-id>
X-Webhook-Delivery-Id: <delivery-id>
X-Webhook-Event: <event-type>
```

The webhook's custom headers are added after these. A custom header with the same name replaces BetterDB's value, including `Content-Type` and the `X-Webhook-*` signature headers. Five names are never sent from custom headers: `Host`, `Content-Length`, `Transfer-Encoding`, `Connection` and `Upgrade`.

### Failing node on cluster alerts

On a cluster connection, an alert that is about one node names it in `node`:

```json
"node": {
  "nodeId": "e7d1eecce10fd6bb5eb35b9f99a514335d9ba9ca",
  "address": "10.0.1.12:6379",
  "role": "primary",
  "shardId": "8f3c1d5e0a9b4c7d2e6f1a0b3c4d5e6f7a8b9c0d",
  "availabilityZone": "eu-west-1a",
  "collected": true,
  "connectionId": "conn-7"
},
"nodeUrl": "https://monitor.example.com/cluster?tab=nodes&node=e7d1eecce10fd6bb5eb35b9f99a514335d9ba9ca&connection=conn-1"
```

| Field | Meaning |
| --- | --- |
| `node.nodeId` | The node's cluster id |
| `node.address` | `host:port` as the cluster reports it |
| `node.role` | `primary`, `replica`, or `unknown` for a node that is still joining or has left the cluster view |
| `node.shardId` | From `CLUSTER SHARDS`. Absent on servers without that command |
| `node.availabilityZone` | From the server, or from the connection's zone map. Absent when neither gives one |
| `node.collected` | `false` when no connection of the monitor points at this node, so its own metrics are not gathered. This is the usual case for the other nodes of a cluster with auto-registration off |
| `node.connectionId` | The connection that collects the node. Absent when `collected` is `false` |
| `nodeUrl` | Opens that node on the Cluster page. Only on `anomaly.detected` and `anomaly.sequence.detected`, and only when `FRONTEND_URL` is set |

Which alerts carry it:

| Event | `node` |
| --- | --- |
| `anomaly.detected` | The node of the anomaly event. See [which node each event type names](./anomaly-detection.md#failing-node-on-cluster-events), including the types that name none |
| `anomaly.sequence.detected` | `nodes`: every node named by the events of the sequence, each once, in the order of the events. Left out when none of them names a node. `nodeUrl` opens the node of the first event |
| `failover.started`, `failover.completed` | The node that changed role, with the role it changed to |
| `data.loss.detected` | The node that was read |
| `retry_amplification.detected` | The primary the finding was read on |
| `placement.action.started`, `placement.action.stopped` | The hot shard the action moves slots off |
| `replication.divergence`, `replication.recovered` | The replica in `replica`, not the primary in `instance`. `replication.recovered` names the node stored on the divergence event it closes, so both name the same node and role when the replica's address was reused or its role changed in between. This holds while BetterDB still has that event in memory (the recent events and incidents of the connection) and for an event a restart left open. For an older event it names the node at the replica's address in the current cluster view, with `role` `unknown` when that view is old |

`node` is left out on a standalone or Sentinel connection, and when the node cannot be found in the cluster view. `replication.lag`, `cluster.failover`, `cluster.demoted.writes` and `cluster.bus.corruption` do not carry it yet.

The Slack and Discord formats add a **Node** field: `10.0.1.12:6379 (primary, shard 8f3c1d5e, eu-west-1a)`, with `not collected` at the end when it applies. A sequence alert lists up to 5 nodes under **Nodes**.

### Event-Specific Payloads

#### instance.down / instance.up

```json
{
  "message": "Database instance unreachable: Connection refused",
  "reason": "Connection refused",
  "detectedAt": "2024-01-28T12:00:00.000Z"
}
```

BetterDB checks every connection in rounds, and starts the next round 10
seconds after the previous one ends. A refused or dropped connection raises
`instance.down` on the first failed check. A database that keeps the
connection open but does not answer a ping within 5 seconds counts as one
missed check. Such a check takes the full 5 seconds, so a database that does
not answer is checked about every 15 seconds. Two of these checks missed in a
row raise `instance.down` with the reason `Database ping timed out`. A stall
shorter than 15 seconds does not page anyone; the event usually comes 20 to 35
seconds after the database stops answering. Health requests from the dashboard
or the Prometheus poll do not count as checks.

For a connection BetterDB opens itself, every check after the first missed one
also pings once over a new connection. If that answers, the database is up and
only BetterDB's own client is busy, for example behind a long search, so
nothing is raised. If it stays busy for six checks in a row (about 80
seconds), BetterDB reconnects its client without raising an event. If the new
connection gets no answer either, BetterDB raises `instance.down`, closes its
client to that database and reconnects. Agent and external connections keep
their client and are reported down after two missed checks.

`instance.up` follows the first ping that answers.

#### memory.critical

```json
{
  "metric": "memory_used_percent",
  "value": 92.5,
  "threshold": 90,
  "maxmemory": 1073741824,
  "usedMemory": 993001472,
  "message": "Memory usage critical: 92.5% (threshold: 90%)"
}
```

#### connection.critical

```json
{
  "metric": "connected_clients_percent",
  "value": 95.2,
  "threshold": 90,
  "maxClients": 10000,
  "connectedClients": 9520,
  "message": "Connection usage critical: 95.2% (threshold: 90%)"
}
```

#### client.blocked

```json
{
  "reason": "auth",
  "username": "app_user",
  "clientInfo": "192.168.1.100:54321",
  "count": 5,
  "timestamp": 1706457600,
  "message": "Client blocked: authentication failure by app_user@192.168.1.100:54321 (count: 5)"
}
```

#### writes.rejected / writes.recovered

Fired when the server starts and stops refusing writes. None of these conditions moves memory, CPU or latency, so they are read from the `persistence` and `errorstats` INFO sections the metrics poll already fetches.

`writes.rejected` opens with `severity: "warning"` as soon as persistence fails (`rdb_last_bgsave_status:err`, which makes the server reply `MISCONF` to writes under the default `stop-writes-on-bgsave-error yes`, or `aof_last_write_status:err`), before any client has been refused. When it opens because clients already received errors, `severity` is `"critical"` and `rejectedSinceLastPoll` holds the per-code counts. `OOM`, `READONLY` and `NOREPLICAS` leave no persistent "still broken" flag, so one quiet poll is not proof of recovery. `writes.recovered` fires when:

- 60 seconds pass with no new rejections and, for `maxmemory_reached`, `used_memory` minus `mem_not_counted_for_evict` is below `maxmemory` (matching Redis' own check).
- Only edges with `rdb_bgsave_failed` or `aof_write_failed` also require INFO persistence to report the statuses as `ok`; a missing persistence section keeps those open. The RDB status is ignored when a failed BGSAVE doesn't stop writes (`stop-writes-on-bgsave-error no` or no `save` points).
- Errorstats-only edges (`maxmemory_reached`, `write_to_replica`, `min_replicas_not_met`, `persistence_failed`) don't depend on persistence, so they also recover on hosts that hide the persistence section.

| Cause | Meaning |
|-------|---------|
| `rdb_bgsave_failed` | Last BGSAVE failed (disk full, fork ENOMEM, permissions) — clients get `MISCONF`. Only reported when `stop-writes-on-bgsave-error yes` and save points are configured; if `CONFIG GET` is blocked it is assumed to be on |
| `aof_write_failed` | Last AOF write failed — clients get `MISCONF` |
| `maxmemory_reached` | `OOM command not allowed` (e.g. `noeviction` at `maxmemory`) |
| `write_to_replica` | `READONLY` — clients writing to a replica, typically stale topology after failover |
| `min_replicas_not_met` | `NOREPLICAS` — `min-replicas-to-write` not satisfied |
| `persistence_failed` | `MISCONF` seen with no blocking persistence failure visible (status cleared, persistence section absent, or BGSAVE failure not configured to stop writes) |

`READONLY` from a node that reports `role:slave` is expected (probes, misrouted clients) and never opens an edge; it only alerts on a node that reports `role:master`.

On the first poll error counters are only baselined, so historical counts never alert; a persistence failure is still detected immediately. A counter drop (restart, `CONFIG RESETSTAT`) re-baselines instead of firing. `errorstats` needs Redis 6.2+ or Valkey; on older servers only the persistence causes are detected.

If clients start receiving errors (or a new cause appears) while an edge is open, `writes.rejected` is sent once more with `escalated: true`. Its `severity` is `"critical"` when clients are receiving errors; a new persistence cause with no client errors yet keeps `"warning"`. It is not re-sent while the edge stays critical with the same causes, and once an edge has gone critical every later escalation reports `"critical"`.

| Field | Type | Description |
|-------|------|-------------|
| `causes` | string[] | Active causes on this poll (see table above); empty on `writes.recovered` |
| `severity` | `"warning"` \| `"critical"` | `critical` once clients have received a rejection error on this edge |
| `rejectedSinceLastPoll` | object | Rejection errors returned to clients since the last poll, by code (`MISCONF`, `OOM`, `READONLY`, `NOREPLICAS`) |
| `rejectingForMs` | number | Time since the edge opened; on `writes.recovered`, how long writes were rejected |
| `escalated` | boolean | Present and `true` only on a repeated `writes.rejected` for an edge that is already open |
| `message` | string | Human-readable summary |

Escalation of an open edge, after clients start receiving `MISCONF`:

```json
{
  "causes": ["rdb_bgsave_failed"],
  "severity": "critical",
  "rejectedSinceLastPoll": { "MISCONF": 250 },
  "rejectingForMs": 5000,
  "escalated": true,
  "message": "Writes are being rejected (rdb_bgsave_failed) and clients are receiving errors",
  "timestamp": 1706457600000,
  "instance": { "host": "localhost", "port": 6379 }
}
```

```json
{
  "causes": [],
  "severity": "warning",
  "rejectedSinceLastPoll": {},
  "rejectingForMs": 95000,
  "message": "Writes accepted again after 95s",
  "timestamp": 1706457695000,
  "instance": { "host": "localhost", "port": 6379 }
}
```

#### slowlog.threshold (Pro)

```json
{
  "slowlogCount": 150,
  "windowSeconds": 300,
  "threshold": 100,
  "message": "150 new slow log entries in the last 5 minutes (threshold 100)",
  "timestamp": 1706457600000
}
```

`slowlogCount` is the number of entries added to the slow log in the last `windowSeconds` (300), not the length of the log. `SLOWLOG LEN` only goes down on `SLOWLOG RESET`: once a server has had as many slow commands as `slowlog-max-len` (128 by default), it stays at that number. The alert counts new entries the same way slow log anomaly detection does:

- BetterDB's own clients are left out, and so is anything matched by [`ANOMALY_SLOWLOG_IGNORE_CLIENT_PREFIXES` or `ANOMALY_SLOWLOG_IGNORE_COMMANDS`](configuration.md).
- Entries dropped from the log before BetterDB read them are estimated, so a burst larger than the log is not capped at its size.
- Entries already in the log when BetterDB first reads a server are not counted. This includes entries logged while BetterDB was not running.
- The slow log is read every 30 seconds, so an alert can take that long.

The alert fires when the count reaches the threshold, and can fire again after the count has dropped below 90% of it (see `hysteresisFactor`).

**Upgrading.** Before this change the threshold was compared with `SLOWLOG LEN`. A threshold you set keeps its number and now means new entries in 5 minutes, so check any value you chose to match the size of the log.

#### replication.lag (Pro)

```json
{
  "lagSeconds": 45,
  "threshold": 30,
  "masterLinkStatus": "up",
  "message": "Replication lag (45s) exceeds threshold (30s)",
  "timestamp": 1706457600000
}
```

#### replication.divergence (Pro)

Sent when a divergence opens or escalates, once the event has been saved. If storage is down the webhook waits for the retry, and is skipped if the event closes first. `reason` is one of `growth`, `ceiling`, `not_catching_up`, `not_applying` or `not_acking`. `not_applying` means writes have stopped and the gap is not draining; a window counts as stopped when the replication stream stays under 4 KiB/s, so PINGs count as idle. `secondsBehind` is `null` when writes have stopped.

When the primary and the stalled replica are both monitored, a webhook subscribed to both `replication.lag` and `replication.divergence` gets one alert when the replica stops acknowledging writes, whichever is delivered first:

- **Divergence first.** Once the webhook has received a `not_acking` divergence for the open stall, the replica's `replication.lag` alert is skipped. A divergence with another reason does not skip it. The skipped alert stays latched, so it is not sent until lag drops below the recovery level and crosses the threshold again, even if the stall recovers in between.
- **Lag first.** If the webhook's lag alert is still active when the stall opens with `not_acking`, that divergence is skipped, and so is the stall's `replication.recovered`. A lag alert covers one stall only: an escalation to `critical` is sent (followed by `replication.recovered`), and so is any later stall.

An alert only counts once its delivery succeeds, so a failed or dropped delivery never suppresses the other one. Divergences with other reasons are always sent. The anomaly event is still recorded either way.

`replicaView` is what the replica itself reported when the monitor could read it: `gapBytes` from its `slave_repl_offset`, `linkStatus` from `master_link_status`, and `applyBacklogBytes`, the data it has received but not applied (`null` when the server does not report `slave_read_repl_offset`). It is `null` when the replica could not be read. A divergence is not sent when the replica reports its link is up and it is less than 1 MiB behind, except a `not_acking` one: that is still sent, and its message says the replica's acknowledgements are not reaching the primary. See [Replica cross-check](./anomaly-detection.md#replication_divergence).

On a cluster the payload also carries `node`, the replica in `replica` (see [Failing node on cluster alerts](#failing-node-on-cluster-alerts)).

Detection works on windows of at least 30 seconds, or three poll intervals if that's longer. If polling stops for longer than a window and more than twice the previous gap between polls, the monitor treats it as an outage: every streak restarts, so an alert can take several windows to fire after polling resumes. A divergence that was already open stays open. Polling that stays steadily slower than a window is not an outage, and detection continues on longer windows.

```json
{
  "replica": "10.0.0.2:6379",
  "level": "critical",
  "reason": "ceiling",
  "gapBytes": 629145600,
  "secondsBehind": 600,
  "bytesPerSec": 1048576,
  "slopeBytesPerWindow": -1048576,
  "windowCount": 2,
  "correlatedSignals": ["memory_used"],
  "replicaView": { "gapBytes": 629145600, "linkStatus": "up", "applyBacklogBytes": 524288000 },
  "message": "CRITICAL: Replica 10.0.0.2:6379 is 600 MB (~600s at the current write rate) behind the primary; it has stayed at least 120s behind for 2 windows. The replica confirms it is 600 MB behind; it has received 500 MB it has not applied yet, so it is slow to apply.",
  "timestamp": 1706457600000,
  "instance": { "host": "10.0.0.1", "port": 6379 },
  "connectionId": "conn-1"
}
```

#### replication.recovered (Pro)

`reason` is `caught_up` when the replica stays under the alert thresholds for two windows: its gap is below 1 MiB, or less than 5 seconds behind at the current write rate. `gapBytes` can therefore be above zero, and above 1 MiB on a fast primary. It is `resolved_after_restart` when the monitor closes a divergence the previous run left open and the replica has stayed under the alert thresholds for two windows; `gapBytes` is then `null`. A replica that is still behind but below the alert thresholds keeps its event open.

No `replication.recovered` is sent when the replica was not seen to catch up: when an alerted replica goes offline or drops out of the primary's replica list, when the node stops being a primary, or when a replica with a restart-orphaned event is gone. The anomaly event closes silently, because a dropped replica is usually worse off than one that was behind. Treat a missing recovery as unknown, and watch `replication.lag` or the replica's connection state if you need to page on it.

If the replica alerts again, the old event closes with no `replication.recovered`, since the new `replication.divergence` replaces it. A restart sends at most one per replica, and none when the event was already resolved elsewhere. Removing a connection closes its divergence events without sending `replication.recovered`.

```json
{
  "replica": "10.0.0.2:6379",
  "reason": "caught_up",
  "gapBytes": 0,
  "message": "Replica 10.0.0.2:6379 is back under the alert thresholds.",
  "timestamp": 1706457660000,
  "instance": { "host": "10.0.0.1", "port": 6379 },
  "connectionId": "conn-1"
}
```

#### cluster.failover (Pro)

```json
{
  "clusterState": "fail",
  "previousState": "ok",
  "slotsAssigned": 16384,
  "slotsFailed": 128,
  "knownNodes": 6,
  "message": "Cluster state changed from ok to fail",
  "timestamp": 1706457600000
}
```

The event is sent once per cluster, not once per registered connection. When several connections of one cluster see the same change, only the first one reports it:

| Change | Reported again after |
|---|---|
| Outage: cluster state goes to `fail`, new slot failures, or both | 1 minute, or sooner when a node that was seen recovering fails again |
| Recovery: cluster state goes back to `ok` | 1 minute, or sooner when a node that was seen failing again recovers |
| A replica is promoted | 10 minutes for the same new primary, or as soon as that node is promoted again at a later config epoch |

A state failure and slot failures count as one outage, whichever is seen first and by whichever connection. Nodes do not change state at the same moment: a node that only shows the failure after the recovery was reported is a late view of the same outage, and neither its failure nor its recovery is reported again. An outage and a promotion are separate changes. When one poll sees both, they share one event that lists the reasons of both. When they are seen in different polls, each sends its own event. The old primary coming back as a replica and replicas moving to the new primary belong to that promotion and are not reported again. Connections belong to the same cluster when their `CLUSTER NODES` views share a node that is not flagged `fail`, `fail?`, `noaddr` or `handshake`. A node whose view lists only itself, such as one just removed from the cluster or a fresh node that has not joined yet, is on its own: what it reports goes to webhooks scoped to its own connection and to webhooks with no connection.

The event is filed under the seed connection when the connection that saw the change was registered automatically from that seed, also while the seed itself is not connected. Otherwise it is filed under the connection that saw it first. An automatically registered node that reads another cluster than its seed, for example a fresh node that came up at the same address, counts as a connection of that other cluster and not of the seed. The same rule decides which connection the OTLP log record is sent for.

Every webhook of the cluster receives the event once:

- A webhook scoped to the filing connection, or one with no connection, receives it under the filing connection.
- A webhook scoped to any other connection of the same cluster, a second connection you added or an automatically registered node, also receives it. In that delivery `connectionId` and `instance` are the connection the webhook is scoped to; the rest of the payload is the same.
- A webhook scoped to a connection of another cluster does not receive it.

#### anomaly.detected (Pro)

```json
{
  "anomalyId": "anom-550e8400-e29b-41d4-a716-446655440000",
  "metricType": "ops_per_sec",
  "anomalyType": "spike",
  "severity": "warning",
  "value": 50000,
  "baseline": 10000,
  "stdDev": 5000,
  "zScore": 4.2,
  "threshold": 3.0,
  "message": "Unusual spike in ops_per_sec: 50000 (baseline: 10000, z-score: 4.2)",
  "timestamp": 1706457600000,
  "incidentUrl": "https://monitor.example.com/anomalies/incidents/by-event/anom-550e8400-e29b-41d4-a716-446655440000?at=1706457600000&connection=conn-1"
}
```

`incidentUrl` opens the incident that holds the event. It is only present when `FRONTEND_URL` is set.

Some checks judge a cluster as a whole, so [one connection raises one alert for all of them](anomaly-detection.md#checks-that-run-once-per-cluster), for example a primary with no slots left in the shard of the primary that owns its slots. As with `cluster.failover`, every webhook of the cluster receives such an alert once: webhooks scoped to the connection the alert is stored under, and webhooks with no connection, receive it under that connection, and a webhook scoped to any other connection of the cluster also receives it. In that delivery `connectionId` and `instance` are the connection the webhook is scoped to. The rest is the same, including `incidentUrl` and `nodeUrl`, which open the connection the event is stored under. For these alerts only the `anomaly.detected` delivery reaches other connections. A grouped spike finding is the other case: its `connection.spike` or `latency.spike` event also reaches the webhooks of the affected nodes (see [Spikes on most of a cluster](anomaly-detection.md#spikes-on-most-of-a-cluster)). Other anomaly alerts reach the webhooks of their own connection and webhooks with no connection.

On a cluster the payload also carries `node` and `nodeUrl` for an event that is about one node (see [Failing node on cluster alerts](#failing-node-on-cluster-alerts)).

A finding on a primary that a cluster connection reads but that is not registered, such as `reshard_shard_skew` or `hot_shard`, also carries `nodeAddr`, and its `sourceHost` and `sourcePort` are that primary's address rather than the registered node's. A `topology_divergence` event carries them too when exactly one node disagrees with the rest; when several nodes stand on each side it has no `nodeAddr`, and the nodes are named in the `message` (see [topology_divergence](anomaly-detection.md#topology_divergence)). A `partial_membership` event carries the address of the node that has only partly joined; its `message` names the peers that know it, those that do not, and the `CLUSTER MEET` command to run, and its `value` is the number of peers it has a broken link with (see [partial_membership](anomaly-detection.md#partial_membership)). When no view has an address for the node, the event has no `nodeAddr`. The `message` then says so and gives no command, as it does when the address is a host name or no peer that showed the gap gave a view.

**Key names in `hot_shard` messages.** On a cluster with an LFU `maxmemory-policy`, the `message` of a `hot_shard` event names up to 3 of the hottest keys it sampled on the shard, for example `Hot keys: "user:42" (freq 255), "cart:{9}" (freq 201).` (see [hot keys](anomaly-detection.md#hot_shard)). The sample is the first 500 names of each of the shard's top three slots, so a hotter key can be missing. If your key names hold personal or otherwise sensitive data, such as an email address or a session token, check where the webhook delivers before you subscribe a chat channel or a third-party tool to `anomaly.detected`. Each name is cut to 64 characters, and control and invisible characters are written as `\xNN` or `\u{NNNN}`, so a name cannot add a line. The Slack and Discord formats also escape mentions, links and markdown. The generic format carries the text as it is in a JSON string, so escape it yourself if you forward it to a chat tool.

#### anomaly.sequence.detected (Pro)

```json
{
  "correlationId": "7d0f6f0e-3b0a-4a51-9d57-2f6f6c1b8a10",
  "pattern": "backlog_exhaustion",
  "severity": "critical",
  "diagnosis": "The replication backlog had shrunk below the time a replica needs to reconnect, and a later disconnect outran it and forced a full resync.",
  "recommendations": [
    "Raise repl-backlog-size so a disconnect of this length resumes with a partial sync",
    "Check why the replica disconnected",
    "Act on backlog coverage warnings before a disconnect turns them into a full resync"
  ],
  "values": [
    { "setting": "repl-backlog-size", "current": 1, "target": 64, "unit": "MB" }
  ],
  "anomalyIds": ["anom-1", "anom-2"],
  "metricTypes": ["backlog_coverage_risk", "resync_escalation"],
  "anomalyId": "anom-1",
  "timestamp": 1706457600000,
  "message": "Backlog exhaustion: The replication backlog had shrunk below the time a replica needs to reconnect, and a later disconnect outran it and forced a full resync.",
  "incidentUrl": "https://monitor.example.com/anomalies/incidents/by-event/anom-1?at=1706457600000&connection=conn-1",
  "connectionId": "conn-1"
}
```

Notes:
- `anomalyId` and `timestamp` are the first event listed in `anomalyIds`. The
  alert is sent under that event's connection. A sequence can span several nodes of a
  cluster; a webhook scoped only to another connection of the same sequence
  does not receive it.
- `incidentUrl` opens the incident that holds the sequence. It is only present
  when `FRONTEND_URL` is set.
- `values` is only present when the match carries settings to change.
- On a cluster, `nodes` lists the nodes the events of the sequence name and
  `nodeUrl` opens the node of the first event (see
  [Failing node on cluster alerts](#failing-node-on-cluster-alerts)).
- Sent once per recorded match, and again when a compound rule replaces it
  with a more severe diagnosis. Nothing is sent on recovery.

#### cve.critical_detected (Pro)

Fired only when a CVE scan finds new critical findings vs the previous stored
scan (fire on change — dataset refresh alone does not spam).

Notes:
- The first scan after enabling CVE (or upgrading) only establishes the
  baseline and does not fire.
- Degraded scans still fire with `"partial": true` (unreachable nodes,
  missing sources, unknown topology/modules): counts are a floor, not a
  ceiling, so a permanently degraded scan cannot mute alerting forever.
  Findings on nodes that first appear after a partial baseline stay suppressed
  so recovery from a blip does not page. When module inventory is unknown
  for a node, its last-known module findings are carried forward, so a
  transient MODULE LIST failure neither hides nor re-alerts them; genuinely
  new module CVEs still fire on recovery.
- A single finding that is both critical and KEV-exploited emits both
  `cve.critical_detected` (Pro) and `cve.kev_detected` (Enterprise) plus one
  OTel event each, so subscribe accordingly.
- Findings matched only through NVD data for a branch the vendor advisory
  doesn't list (typically an end-of-life branch, shown with confidence `broad`)
  are shown in the UI but don't fire these events unless
  `CVE_ALERT_ON_BROAD=true`. Other findings fire regardless of confidence.

```json
{
  "criticalCount": 2,
  "kevCount": 1,
  "fingerprint": "a1b2c3d4e5f60718",
  "datasetVersion": "2026-09-15T00:00:00Z",
  "topFindings": [
    { "cveId": "CVE-2026-12345", "severity": "critical", "knownExploited": true, "fixedIn": "8.0.10", "confidence": "exact" }
  ],
  "drift": false,
  "partial": false,
  "message": "New critical CVEs detected (2 critical, 1 exploited (KEV)) on connection conn-1",
  "timestamp": 1706457600000
}
```

#### scaling_readiness.low (Pro)

Fires once when a connection's scaling readiness score drops to or below its alert threshold (default 40, maximum 80) and re-arms after the score recovers above the hysteresis margin. Configure the threshold on the Scaling Readiness page.

```json
{
  "score": 32,
  "threshold": 40,
  "band": "red",
  "bindingDimension": "memory",
  "summary": "Memory is your binding constraint (91% of 4 GB).",
  "dimensions": [
    { "key": "memory", "score": 12, "excludedReason": null },
    { "key": "connections", "score": null, "excludedReason": "Not reported over OTLP" }
  ],
  "message": "Scaling readiness 32 dropped to 40 or below: Memory is your binding constraint (91% of 4 GB).",
  "timestamp": 1735689600000
}
```

#### kv_cache.hit_rate_low (Pro)

Fires once per engine and model when the LMCache token hit rate over the last 15 minutes drops to or below the connection's threshold (default 0.2, maximum 0.9). A window is checked only when it holds at least 10,000 requested tokens. It re-arms after the hit rate recovers above `threshold × 1.1` (the fixed global hysteresis factor of 0.9, mirrored for a below-threshold alert), so a 0.2 threshold re-arms above 0.22. A webhook's own `alertConfig.hysteresisFactor` does not apply to this event. Configure the threshold on the KV Cache page; see [KV Cache Monitoring](kv-cache-monitoring).

```json
{
  "connectionId": "conn-1",
  "engineId": "9d1f6c52-3a7e-4b1c-8f2d-5e0a4c7b9d13",
  "engineName": "vllm-prod",
  "model": "meta-llama/Llama-3.1-8B-Instruct",
  "hitRate": 0.12,
  "threshold": 0.2,
  "requestedTokens": 184320,
  "windowMs": 900000,
  "message": "LMCache hit rate for meta-llama/Llama-3.1-8B-Instruct on vllm-prod is 12.0% (threshold 20.0%)",
  "timestamp": 1735689600000,
  "instance": { "host": "valkey.example.com", "port": 6379 }
}
```

#### kv_cache.eviction_risk (Pro)

Fires once per connection and reason when a footprint collection finds LMCache at risk of losing or being unable to shed keys, and re-arms when the condition clears (`active` returns to `false`). `unevictable` clears on the first collection where it no longer holds; `evicting` clears only after 3 collections in a row without evictions under memory pressure (about 15 minutes at the default `KV_CACHE_FOOTPRINT_INTERVAL_MS`). `reason` is `unevictable` (the policy starts with `volatile-` and at least 90% of the sampled LMCache keys have no TTL) or `evicting` (keys were evicted since the last collection, `used_memory` is at least 90% of `maxmemory`, and LMCache holds at least half of `used_memory`). `evictedKeysDelta` is `null` on the first collection after startup. `lmcacheMemoryShare` and `noTtlRatio` are fractions between 0 and 1.

```json
{
  "connectionId": "conn-1",
  "reason": "unevictable",
  "active": true,
  "policy": "volatile-lru",
  "usedMemory": 3758096384,
  "maxmemory": 4294967296,
  "lmcacheMemoryShare": 0.92,
  "noTtlRatio": 1,
  "evictedKeysDelta": null,
  "message": "LMCache keys have no TTL under volatile-lru; Valkey cannot evict them",
  "timestamp": 1735689600000,
  "instance": { "host": "valkey.example.com", "port": 6379 }
}
```

#### latency.regression.detected (Pro)

Fires when a command's P99 latency regresses after an upgrade or degrades for a sustained period. `basis` says how the P99s were measured: `interval` (`LATENCY HISTOGRAM` deltas pooled per command until a sample holds at least 1,000 calls, estimated inside factor-2 buckets) or `cumulative` (`INFO latencystats` since server start, used when the connection has no usable histogram data; `+latency|histogram` enables `interval`). `runbook` differs by basis: cumulative findings point to `GET /metrics/latencystats/history`; interval findings point to the stored histograms instead, because that endpoint is cumulative. The first step names the `X-Connection-Id` header to send, with the ID of the affected connection (`env-default` in the example).

```json
{
  "kind": "sustained_degradation",
  "currentVersion": "8.1.0",
  "commands": [
    { "command": "hmget", "baselineP99Us": 2000, "currentP99Us": 6000, "degradationFactor": 3, "callsPerMin": 120 }
  ],
  "topologyRefreshCorrelated": false,
  "basis": "interval",
  "prefetchBatchMaxSize": null,
  "runbook": ["This finding uses pooled per-interval P99s (at least 1,000 calls each) from consecutive LATENCY HISTOGRAM snapshots: compare the bucket deltas of each command before and after the change via GET /latency-analytics/histograms with the X-Connection-Id header set to env-default (and startTime, endTime, limit). GET /metrics/latencystats/history is cumulative since server start and can look flat for this regression."],
  "message": "Sustained P99 latency degradation: hmget p99 6.0ms (baseline 2.0ms, 3.0x).",
  "timestamp": 1735689600000,
  "instance": { "host": "valkey.example.com", "port": 6379 }
}
```

#### retry_amplification.detected (Pro)

Fires when the anomaly detector sees a self-sustaining retry loop rather than a transient blip. Polls are grouped into 60-second windows and compared with the median of the last 30 normal windows (detection starts after 10). A window is hot when commands per client are at least 1.3× baseline, ops/s at least 1.2× baseline and the client count within ±15% of baseline, while a P99 latency regression, an error-reply burst or connection churn is present. A burst shorter than 3 hot windows is treated as transient and never alerts. After 3 hot windows the event fires in one of two shapes, given in `pattern`:
- `rising`: load rises at least 10% and moves with stress inside the run (`correlation` ≥ 0.5).
- `step`: the last 3 windows hold at 2× baseline or more with an error-reply or reconnect burst. `correlation` is `null` for this shape.

`level` is `critical` while saturation is active in the latest window, otherwise `warning`. It fires when a run first reaches a level and each time it rises to `critical` again after falling back to `warning`. A fall to `warning` does not fire. It is sent when the event is first saved, so it waits for storage if a save has to be retried, and a finding that is never saved sends nothing. It re-arms after 2 normal windows.

This event replaces the generic `anomaly.detected` for retry amplification, so one finding is delivered once.

`trigger` is the stress signal that showed up first: `latency`, `errors` or `churn`. `loadRatio` is commands per client against baseline; `value` is the same ratio rounded to two decimals against a `baseline` of 1, which is what Slack and Discord show. `topContributors` lists up to 5 clients grouped by name, then user, then IP; a connection captured before it ran `CLIENT SETNAME` counts under the name it set later, and BetterDB's own connections are left out. `commandRateGrowth` compares each client's command rate during the episode with its rate just before the episode and needs CLIENT LIST `tot-cmds` (Valkey 8+). It is `null` for a client with no reading from before the episode. On older servers it is `null` for every client, and clients are ranked by `newConnections` (reconnects seen in client snapshots). `topContributors` is `null` when neither source could be read.

On a cluster or Sentinel connection the finding can come from another primary the connection reads rather than the registered node. `instance` is then that primary's address, `connectionId` stays the cluster or Sentinel connection, and `topContributors` is `null`. On a cluster `node` names that primary (see [Failing node on cluster alerts](#failing-node-on-cluster-alerts)).

```json
{
  "metricType": "retry_amplification",
  "value": 1.9,
  "baseline": 1,
  "level": "warning",
  "trigger": "latency",
  "windows": 3,
  "loadRatio": 1.9,
  "pattern": "rising",
  "correlation": 0.97,
  "topContributors": [
    { "key": "checkout", "keyKind": "name", "commandRateGrowth": 4.8, "newConnections": 12, "connections": 40 }
  ],
  "message": "WARNING: Retry amplification — commands per client at 1.9× baseline for 3 min while connected clients stay flat at ~120; load is rising with stress (r=0.97). Trigger: a latency regression (COMMAND_P99). Without client backoff the loop keeps feeding itself. Top clients: name checkout (cmds 4.8×, 12 reconnects).",
  "timestamp": 1735689600000,
  "instance": { "host": "valkey.example.com", "port": 6379 }
}
```

#### placement.action.proposed (Pro)

Fires when a cluster in [Approve mode](./anomaly-detection.md#approving-a-slot-move) proposes a slot move. Nothing moves until an admin approves it. The proposal expires at `expiresAt`, 30 minutes after it was made, unless it is approved or rejected first. An approval that finds the hot shard's current plan no longer matches the proposal expires it then, before the 30 minutes are up. When the plan of its hot shard changes or the placement policy is saved again, the proposal ends early only when the hot shard is still over its trigger, the hourly budget leaves room for at least one move of the new plan, and the proposal was made by the same monitor; otherwise the proposal stays open with its old plan until it expires. It also ends early once no current plan includes it, for example when its hot shard is under its trigger, is excluded or no longer owns slots, but not while the trigger has too short a history to judge, nor while the monitor only lacks the plan for now, as while another approved action runs or after a restart. Once it has ended, a new `placement.action.proposed` is sent for the new plan, unless the new plan sends a slot rejected in the last 30 minutes to the same target, in which case no new event is sent. `moves` lists each target with the number of slots it would get, and `slots` is their sum, which is also `value`.

```json
{
  "metricType": "placement_action",
  "value": 22,
  "actionId": "5b0f2c1e-8a4d-4c55-9f0e-1d2a3b4c5d6e",
  "sourceShardId": "8f3c1d5e0a7b6c4d2e1f0a9b8c7d6e5f4a3b2c1d",
  "moves": [
    { "targetShardId": "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b", "targetAddr": "10.0.0.2:6379", "slots": 10 },
    { "targetShardId": "2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c", "targetAddr": "10.0.0.3:6379", "slots": 12 }
  ],
  "slots": 22,
  "message": "Proposes moving 22 slots off 10.0.0.1:6379 in 2 steps: 10 to 10.0.0.2:6379, 12 to 10.0.0.3:6379.",
  "expiresAt": 1735691400000,
  "timestamp": 1735689600000,
  "instance": { "host": "valkey.example.com", "port": 6379 }
}
```

#### placement.action.started (Pro)

Fires when the first step of a slot move started from this monitor is sent. A move that the server refuses at its first step sends nothing. It is sent when its [`placement_action`](./anomaly-detection.md#placement_action) event is first saved, and replaces `anomaly.detected` for that event. When that first save fails and the action ends before a later save succeeds, the event is saved already resolved and neither webhook is sent; the move is still listed and in the activity log. Later steps of the same action send nothing.

`kind` is `spread`, or `rollback` for a move that puts the slots of an earlier one back. `mode` is the placement mode when the action was created, and `approvedBy` says where it was approved (`ui`, `mcp` or `system`). `moves` lists each target with the number of slots it gets, and `slots` is their sum, which is also `value`.

```json
{
  "metricType": "placement_action",
  "value": 22,
  "actionId": "5b0f2c1e-8a4d-4c55-9f0e-1d2a3b4c5d6e",
  "kind": "spread",
  "mode": "approve",
  "approvedBy": "ui",
  "sourceShardId": "8f3c1d5e0a7b6c4d2e1f0a9b8c7d6e5f4a3b2c1d",
  "moves": [
    { "targetShardId": "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b", "targetAddr": "10.0.0.2:6379", "slots": 10 },
    { "targetShardId": "2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c", "targetAddr": "10.0.0.3:6379", "slots": 12 }
  ],
  "slots": 22,
  "message": "Moving 22 slots off 10.0.0.1:6379 in 2 steps: 10 to 10.0.0.2:6379, 12 to 10.0.0.3:6379.",
  "timestamp": 1735689600000,
  "instance": { "host": "valkey.example.com", "port": 6379 }
}
```

#### placement.action.completed (Pro)

Fires when a finished slot move has been measured on node CPU over `verifyMinutes`, at most 59 minutes (see [Verifying a slot move](./anomaly-detection.md#approving-a-slot-move)). `verdict` is `pass` when the CPU of the hot shard's node dropped as projected, `ineffective` when it dropped by less than `verifyTolerance` (0.5 by default) of what was projected, `inconclusive` when reads were missing (no node CPU for the hot shard's node or a target before the move or during the window, or a primary that had node CPU before the move with too few reads in the window, and neither the node CPU limit nor a `PING` rule broken, with `reason` `no_samples`), when a node of the move was no longer listed in the cluster in most of its `PING` rounds (`node_unlisted`, judged before any other rule, since slots cannot be moved back off a node that left), or when the median CPU of the primaries that neither gave nor took slots ended further from where it was before the move than 30% of that median or 30% of the slot CPU the move carried, whichever is larger (of every primary, against the projection, when the move involved them all), and `worse` when a node got worse and the policy does not roll back (`autoRollback` off). A node that got worse makes the move `worse` even when the rest of the cluster moved, and a target over the node CPU limit or a `PING` rule makes it `worse` even when the node CPU of another primary could not be read, or that target had none from before the move. Each node's CPU and `PING` are judged only on that node's own reads, and only when they cover at least half of the window with at least 3 reads. A `pass` ends the move `succeeded`, and so does a `worse` verdict kept because `autoRollback` is off; `ineffective` and `inconclusive` end it in the state of that name. `worse` lists each node with the rule it broke (`node_cpu_limit`, `trigger_ratio` or `ping`), its `value` and the `limit`. For `ping` the limit is `max(50, abortLatencyMs)` ms, as in the safety checks; a node whose `PING`s mostly failed during the window breaks it whatever the limit, and carries `"failed": true`, with `value` set to the 900 ms `PING` timeout. `state` is how the action ended. `projectedDrop` and `actualDrop` are how much the move was projected to lower, and lowered, the CPU of the hot shard's node as a multiple of the median CPU of the primaries; `actualDrop` is also `value` and `projectedDrop` is `baseline`. `actualDrop` and `value` are `null` when the drop was not measured: for an `inconclusive` verdict, and for a `worse` one judged on the node CPU limit or a `PING` rule while the node CPU of a primary could not be compared. `windowMinutes` is the number of minutes the reads actually covered, within a window of `verifyMinutes` capped at 59 because the monitor keeps an hour of node CPU; it is `null` for a verdict stored without it. A move judged after its reads were dropped, for example when no monitor followed it for an hour, is `inconclusive`. A move rolled back for a `worse` verdict sends [`placement.action.rolled_back`](#placementactionrolled_back-pro) instead. `moves` and `slots` count only the steps that moved slots; a step that was never sent, for example because the gate stayed closed for 30 minutes, is left out. `redirects` is present when `MOVED` replies were measured on the nodes that gave up slots: one row per node with `movedPerSecond` (the median over the window, above the node's own rate before the move), `beforePerSecond` (`null` when the node was not read before the move, or its reads then covered less than half of the window, numbered fewer than 3 or stopped before its last third; `movedPerSecond` is then its whole rate), `commandsPerSecond`, `shareOfRequests` (`movedPerSecond` as a share of all the node's requests, redirected ones included), `lastThirdPerSecond` (`null` without two reads in a row inside the last third of the window) and `sustained`, which is `true` when the increase was still there at the end of the window (the slot maps of some clients are stale); the `message` then says so. It is never `true` without a rate from before the move, or without a rate measured inside both the first and the last third of the window. It does not change `verdict`. `node` names the hot shard's node. Only the monitor whose write ended the action sends it, once; when that monitor stops between that write and the send, it is not sent.

```json
{
  "metricType": "placement_action",
  "value": 0.2,
  "baseline": 1.2,
  "actionId": "5b0f2c1e-8a4d-4c55-9f0e-1d2a3b4c5d6e",
  "kind": "spread",
  "state": "ineffective",
  "verdict": "ineffective",
  "projectedDrop": 1.2,
  "actualDrop": 0.2,
  "windowMinutes": 10,
  "worse": [],
  "sourceShardId": "8f3c1d5e0a7b6c4d2e1f0a9b8c7d6e5f4a3b2c1d",
  "moves": [
    { "targetShardId": "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b", "targetAddr": "10.0.0.2:6379", "slots": 10 }
  ],
  "slots": 10,
  "message": "The slot move off 10.0.0.1:6379 did not lower its node CPU as projected.",
  "timestamp": 1735690500000,
  "instance": { "host": "valkey.example.com", "port": 6379 }
}
```

#### placement.action.rolled_back (Pro)

Fires when a rollback ends and when the guard stops a slot move. `actionId` is the move that was rolled back or stopped and `rollbackActionId` the action that moved its slots back (`null` for a guard stop; an automatic rollback that moved nothing, because it was not started within 30 minutes of the verdict, every range was already back, or some moved again since, is stored as a rollback action that ended without moving anything, and `rollbackActionId` names it). `trigger` is `verdict` for a rollback started by a `worse` verdict, with the nodes that got worse in `worse`; `admin` for a rollback an admin asked for; and `guard` for a move the guard stopped because a node it moves slots between got slow. `state` is `rolled_back` when every range is back on its source, `rollback_failed` when the rollback failed, was cancelled, or the guard stopped it, when its connection was removed, whether it was running or still waiting to start, or when an automatic rollback could not be started within 30 minutes of the verdict, `rollback_blocked` when the safety checks held it for 30 minutes, it did not start in time, or another action held its nodes, and `aborted` for a guard stop; `message` gives the reason. Only the monitor whose write ended the rollback, or stopped the move, sends it, once. The source shard of a rollback takes no automatic moves for 24 hours. `moves` lists the ranges the rollback moved back, per target, and `slots` is their sum, which is also `value`; both are empty for a rollback that moved nothing. For a guard stop `moves` lists every step of the stopped move in order, each with the `state` it ended in (`done` moved; see [`placement.action.stopped`](#placementactionstopped-pro) for the others) and the job's `message` when it has one, `slots` is what the plan meant to move, and `slotsMoved` sums the `done` steps; the `message` says the same. A guard stop of a move whose `placement_action` event was never raised carries the moves of the plan, without `state` and without `slotsMoved`.

```json
{
  "metricType": "placement_rollback",
  "value": 10,
  "actionId": "5b0f2c1e-8a4d-4c55-9f0e-1d2a3b4c5d6e",
  "rollbackActionId": "9c8b7a6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
  "state": "rolled_back",
  "trigger": "verdict",
  "worse": [{ "nodeId": "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b", "rule": "ping", "value": 80, "limit": 50 }],
  "sourceShardId": "8f3c1d5e0a7b6c4d2e1f0a9b8c7d6e5f4a3b2c1d",
  "moves": [
    { "targetShardId": "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b", "targetAddr": "10.0.0.2:6379", "slots": 10 }
  ],
  "slots": 10,
  "message": "Rolled back the slot move off 10.0.0.1:6379.",
  "timestamp": 1735691100000,
  "instance": { "host": "valkey.example.com", "port": 6379 }
}
```

#### placement.action.stopped (Pro)

Fires when a slot move that raised its [`placement_action`](./anomaly-detection.md#placement_action) event ends before every step finished, so the cluster may be left with only some of the slots moved. `state` says how it ended:

- `failed`: a step failed, the server refused a later step, the monitor could not find the step's job, or the connection was removed.
- `aborted`: an admin cancelled it. A move the guard stopped is sent as [`placement.action.rolled_back`](#placementactionrolled_back-pro) with `trigger` `guard` instead, not as this event; it carries the same per-step `moves` and `slotsMoved`.
- `expired`: a later step was held back for 30 minutes and no step had finished.

`reason` is the action's message. `moves` lists every step in order, with its target, its slots and the state it ended in: `done` moved, `failed` failed, `cancelled` was cancelled or never sent, `running` was still running when the action ended (when its connection was removed), so its slots may still move, and `sending` was being sent when the action ended, so it may or may not have reached the server. For both, read who owns the step's slots (`CLUSTER SHARDS` or `CLUSTER NODES`) as well as `CLUSTER GETSLOTMIGRATIONS` on the hot shard: a short migration can finish before any read lists its job, so a job missing from that list does not mean its slots did not move. A failed step's `message` is the server's or the job's text. `slotsMoved` sums the `done` steps and is also `value`; `slots` is what the plan meant to move. `node` names the hot shard's node, resolved when the event is sent.

It is sent once per action, by the monitor whose write ended it, also when several monitors share the storage. That monitor reads the saved `placement_action` event to tell that the move started, so this holds when another monitor sent the first step, or restarted after it. One case is left: when a monitor ends the action while another is still saving that event for the first step, the first finds no saved event and sends nothing, and `placement.action.started` then goes out with no `placement.action.stopped` after it. `moves` holds the steps as they were stored when the action ended: the write that ends the action applies only while the steps are as that monitor read them, so a step another monitor finished just before the end is `done`, and a step written after the end is reported as the end left it. It follows the same `placement_action` event as `placement.action.started`, so it normally comes after it. When the first save of that event failed and the action ended before a later save, `placement.action.started` is not sent (see above) and this event can arrive without it. A move whose first step the server refused, or that was never started, sends neither. When the saved event cannot be read, a move with a step that was sent, or was being sent, counts as started, so this event can then arrive without `placement.action.started`, as "failed after moving 0 of N slots". A move whose every step finished is verified instead and sends `placement.action.completed`. If its connection is removed while it is verified, the action ends `failed` and neither this event nor `placement.action.completed` is sent. A move that ran out of time with some steps done is verified too, not stopped; if its connection is removed while it is verified, this event is sent, with the steps that finished as `done` and the others as `cancelled`. A rollback never sends this event. When the connection was removed before the action ended, `data.instance` is the hot shard's address from the plan, while the top-level `instance` of the webhook falls back to the monitor's own source address, since the connection is gone; read the hot shard from `data.instance`.

```json
{
  "metricType": "placement_action",
  "value": 10,
  "actionId": "5b0f2c1e-8a4d-4c55-9f0e-1d2a3b4c5d6e",
  "kind": "spread",
  "mode": "approve",
  "approvedBy": "ui",
  "state": "failed",
  "reason": "ERR Target node is busy",
  "sourceShardId": "8f3c1d5e0a7b6c4d2e1f0a9b8c7d6e5f4a3b2c1d",
  "moves": [
    { "targetShardId": "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b", "targetAddr": "10.0.0.2:6379", "slots": 10, "state": "done" },
    { "targetShardId": "2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c", "targetAddr": "10.0.0.3:6379", "slots": 12, "state": "failed", "message": "ERR Target node is busy" }
  ],
  "slots": 22,
  "slotsMoved": 10,
  "message": "Slot move off 10.0.0.1:6379 failed after moving 10 of 22 slots: 10 to 10.0.0.2:6379 moved, 12 to 10.0.0.3:6379 failed. ERR Target node is busy",
  "startedAt": 1735689600000,
  "timestamp": 1735689900000,
  "instance": { "host": "valkey.example.com", "port": 6379 }
}
```

#### placement.mode.changed (Pro)

Fires when the stored [placement mode](./anomaly-detection.md#placement-modes) of a cluster changes, and when Auto is paused. Saving the mode it already has sends nothing, and so does a cluster stored in Auto that starts or stops running as Approve, for example on `host_changed`, a lapsed licence or `BETTERDB_PLACEMENT_AUTO` off, since its stored mode stays `auto`. `from` and `to` are the modes. `reason` is `admin` for a change an admin made, and `paused` when an admin pauses slot moves in Auto, which keeps the mode (`from` and `to` are both `auto`). A pause sends it only when slot moves were not paused already, so two pauses made at once, also on two monitors, send it once and keep the first pause time. It is `foreign_job` when Auto paused itself because a slot migration it did not start is listed on the cluster: `from` and `to` are both `auto`, the actor is the `system`, and `detail` names the job. When the monitor [drops Auto to Approve](./anomaly-detection.md#placement-modes) it is `unsupported`, `circuit_breaker` or `policy_loosened`, with the `system` actor (`userId` `system:placement`, `email` `null`) and the reason in words in `detail`; only one monitor sends it when several share the storage. `actor` says who made it: `via` is `session`, `token`, `cli`, `system` or `anonymous`, with the `userId` (`anonymous` without sign-in) and the `email`, `null` when none is known. `detail` is `null` for a change an admin made.

```json
{
  "metricType": "placement_mode",
  "from": "approve",
  "to": "auto",
  "reason": "admin",
  "actor": { "via": "session", "userId": "2f6c1a9e-3b7d-4e8f-9a0b-1c2d3e4f5a6b", "email": "ops@example.com" },
  "detail": null,
  "timestamp": 1735691100000,
  "instance": { "host": "valkey.example.com", "port": 6379 }
}
```

#### action.auto.dropped (Pro)

Fires when the monitor sets a kind of action on the [Actions page](./actions.md) from Auto back to Approve on a connection. `kind` is the kind of action, such as `config_set`. `reason` is `circuit_breaker` when two actions Auto started of that kind ended Failed or Blocked, or with a node whose command was sent and whose answer is not known, within 24 hours; it is `unsupported` when the connection no longer takes that kind of change, for example when it is reached through an agent. `detail` says why in words, and `message` names the kind as well, for chat. An admin has to choose Auto again. Only one monitor sends it when several share the storage.

```json
{
  "metricType": "action_mode",
  "kind": "config_set",
  "reason": "circuit_breaker",
  "detail": "2 actions Auto started in the last 24 hours failed, were blocked, or may have changed a node without confirming it.",
  "message": "Auto for Apply a recommended config change was set back to Approve: 2 actions Auto started in the last 24 hours failed, were blocked, or may have changed a node without confirming it.",
  "timestamp": 1735691100000,
  "instance": { "host": "valkey.example.com", "port": 6379 }
}
```

#### scale.recommended (Pro)

Fires when a cluster's [scaling recommendation](scaling-recommendation) opens, and again when its target shard count rises above the highest target it has had. A snoozed recommendation sends nothing, unless the rise ends the snooze. The event is filed under the cluster's seed connection and, as with a cluster-wide `anomaly.detected`, also sent to webhooks scoped to the cluster's other connections; in that copy `connectionId` is the connection the webhook is scoped to. `direction` is `out` for a recommendation to add shards and `in` for one to [remove a shard](scaling-recommendation.md#scale-in). `rules` lists the rules that fired: `cpu`, `memory` or `memory_forecast`; a scale-in recommendation always lists `cpu` and `memory`. `cpu` and `memory` hold the measured average and busiest primary, as fractions, `null` when the rule did not run: over the window for scale out, over the last 14 days for scale in. `uncappedTarget` is above `targetShards` when the load needs more than double the current count. `link` opens the cluster page, as a full address when `FRONTEND_URL` is set.

```json
{
  "clusterId": "conn-1",
  "clusterName": "orders",
  "direction": "out",
  "currentShards": 3,
  "targetShards": 5,
  "uncappedTarget": 5,
  "rules": ["cpu"],
  "cpu": { "avg": 0.76, "max": 0.83 },
  "memory": { "avg": null, "max": null },
  "link": "https://monitor.example.com/cluster?connection=conn-1",
  "message": "orders: Add 2 shards (3 to 5). CPU averaged 76% across the primaries, busiest 83%.",
  "timestamp": 1735689600000,
  "instance": { "host": "valkey.example.com", "port": 6379 }
}
```

A recommendation to remove a shard:

```json
{
  "clusterId": "conn-1",
  "clusterName": "orders",
  "direction": "in",
  "currentShards": 5,
  "targetShards": 4,
  "uncappedTarget": 4,
  "rules": ["cpu", "memory"],
  "cpu": { "avg": 0.3, "max": 0.35 },
  "memory": { "avg": 0.28, "max": 0.31 },
  "link": "https://monitor.example.com/cluster?connection=conn-1",
  "message": "orders: Remove 1 shard (5 to 4). On each of the last 14 days, busiest hour included, CPU and memory stayed at or under 40% on average and 60% on the busiest primary. CPU averaged 30%, memory 28%.",
  "timestamp": 1735689600000,
  "instance": { "host": "valkey.example.com", "port": 6379 }
}
```

#### scale.recommendation_cleared (Pro)

Fires when a scaling recommendation closes. `reason` is `cleared` after 24 hours of measured minutes in which the recommendation no longer held (for scale out, under the line), `acted_on` when the number of slot-owning primaries moved the recommended way (`shardsAfter` is the new count, and `currentShards` the count before), `disabled` when an admin turned the feature, or scale in, off for the cluster, `scale_out` when a recommendation to remove a shard gave way to one to add shards, and `conditions_changed` when a recommendation to remove a shard cleared at once because removing it was no longer safe: the load went over the lines, the projection reached the target, the data no longer fit, an eviction policy appeared, or a primary had no `maxmemory`. After a `conditions_changed` clear, no `scale.recommended` with `direction: in` is sent for 14 days when the load or the projection caused it, and for 24 hours when only the memory checks did, since no scale-in recommendation opens in that time. A snoozed recommendation sends nothing. The other fields and the copies to webhooks of the cluster's other connections are as for `scale.recommended`.

```json
{
  "clusterId": "conn-1",
  "clusterName": "orders",
  "direction": "out",
  "currentShards": 3,
  "targetShards": 5,
  "uncappedTarget": 5,
  "rules": ["cpu"],
  "cpu": { "avg": 0.76, "max": 0.83 },
  "memory": { "avg": null, "max": null },
  "reason": "acted_on",
  "shardsAfter": 5,
  "link": "https://monitor.example.com/cluster?connection=conn-1",
  "message": "orders: the shard count went from 3 to 5. BetterDB recommended this change; it was made outside BetterDB. The load after the change is measured next.",
  "timestamp": 1735696800000,
  "instance": { "host": "valkey.example.com", "port": 6379 }
}
```

#### cve.kev_detected (Enterprise)

Fired only when a CVE scan finds new CISA KEV-exploited findings vs the
previous stored scan, even when severity is below critical.

```json
{
  "kevCount": 1,
  "criticalCount": 0,
  "fingerprint": "a1b2c3d4e5f60718",
  "datasetVersion": "2026-09-15T00:00:00Z",
  "topFindings": [
    { "cveId": "CVE-2026-54321", "severity": "high", "knownExploited": true, "fixedIn": "8.0.10", "confidence": "exact" }
  ],
  "drift": false,
  "partial": false,
  "message": "New exploited (KEV) CVEs detected (1 KEV) on connection conn-1",
  "timestamp": 1706457600000
}
```

#### compliance.alert (Enterprise)

```json
{
  "complianceType": "data_retention",
  "severity": "high",
  "memoryUsedPercent": 92.5,
  "maxmemoryPolicy": "noeviction",
  "message": "Compliance alert: Memory at 92.5% with noeviction policy - data loss risk",
  "timestamp": 1706457600000
}
```

#### audit.policy.violation (Enterprise)

```json
{
  "username": "readonly_user",
  "clientInfo": "10.0.1.50:43210",
  "violationType": "command",
  "violatedCommand": "SET",
  "count": 3,
  "message": "ACL command violation by readonly_user@10.0.1.50:43210 (count: 3)",
  "timestamp": 1706457600000
}
```

#### acl.violation (Enterprise)

```json
{
  "username": "app_user",
  "command": "FLUSHALL",
  "reason": "command",
  "message": "ACL access denied: app_user attempted FLUSHALL",
  "timestamp": 1706457600000
}
```

#### acl.modified (Enterprise)

```json
{
  "modifiedBy": "admin",
  "changeType": "user_added",
  "affectedUser": "new_user",
  "message": "ACL configuration changed: user_added (user: new_user)",
  "timestamp": 1706457600000
}
```

#### config.changed (Enterprise)

```json
{
  "configKey": "maxmemory-policy",
  "oldValue": "noeviction",
  "newValue": "allkeys-lru",
  "modifiedBy": "admin",
  "message": "Configuration changed: maxmemory-policy = allkeys-lru (was: noeviction)",
  "timestamp": 1706457600000
}
```

## Signature Verification

If you configure a webhook secret, BetterDB signs each request using HMAC-SHA256. This allows you to verify that requests are genuinely from your BetterDB instance.

### Signature Algorithm

```
signature = HMAC-SHA256(secret, timestamp + "." + payload)
```

The signature is sent in the `X-Webhook-Signature` header and the timestamp in `X-Webhook-Timestamp`.

### Verification (Node.js)

```javascript
const crypto = require('crypto');

function verifyWebhook(req) {
  const signature = req.headers['x-webhook-signature'];
  const timestamp = req.headers['x-webhook-timestamp'];
  const payload = JSON.stringify(req.body);
  const secret = process.env.WEBHOOK_SECRET;

  // Construct signed payload
  const signedPayload = `${timestamp}.${payload}`;

  // Calculate expected signature
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(signedPayload)
    .digest('hex');

  // Timing-safe comparison
  return crypto.timingSafeEqual(
    Buffer.from(signature),
    Buffer.from(expectedSig)
  );
}

// Express.js example
app.post('/webhooks/betterdb', express.raw({ type: 'application/json' }), (req, res) => {
  if (!verifyWebhook(req)) {
    return res.status(401).send('Invalid signature');
  }

  const event = JSON.parse(req.body);
  console.log('Received event:', event.event);

  // Process webhook...

  res.status(200).send('OK');
});
```

### Verification (Python)

```python
import hmac
import hashlib
from flask import Flask, request, abort

app = Flask(__name__)
WEBHOOK_SECRET = 'your-secret-key'

def verify_webhook(request):
    signature = request.headers.get('X-Webhook-Signature')
    timestamp = request.headers.get('X-Webhook-Timestamp')
    payload = request.get_data(as_text=True)

    # Construct signed payload
    signed_payload = f"{timestamp}.{payload}"

    # Calculate expected signature
    expected = hmac.new(
        WEBHOOK_SECRET.encode(),
        signed_payload.encode(),
        hashlib.sha256
    ).hexdigest()

    # Timing-safe comparison
    return hmac.compare_digest(signature, expected)

@app.route('/webhooks/betterdb', methods=['POST'])
def handle_webhook():
    if not verify_webhook(request):
        abort(401, 'Invalid signature')

    event = request.get_json()
    print(f"Received event: {event['event']}")

    # Process webhook...

    return 'OK', 200
```

### Verification (Go)

```go
package main

import (
    "crypto/hmac"
    "crypto/sha256"
    "crypto/subtle"
    "encoding/hex"
    "fmt"
    "io"
    "net/http"
)

const webhookSecret = "your-secret-key"

func verifyWebhook(r *http.Request, body []byte) bool {
    signature := r.Header.Get("X-Webhook-Signature")
    timestamp := r.Header.Get("X-Webhook-Timestamp")

    // Construct signed payload
    signedPayload := timestamp + "." + string(body)

    // Calculate expected signature
    h := hmac.New(sha256.New, []byte(webhookSecret))
    h.Write([]byte(signedPayload))
    expected := hex.EncodeToString(h.Sum(nil))

    // Timing-safe comparison
    return subtle.ConstantTimeCompare([]byte(signature), []byte(expected)) == 1
}

func handleWebhook(w http.ResponseWriter, r *http.Request) {
    body, _ := io.ReadAll(r.Body)

    if !verifyWebhook(r, body) {
        http.Error(w, "Invalid signature", http.StatusUnauthorized)
        return
    }

    fmt.Println("Webhook verified!")
    w.WriteHeader(http.StatusOK)
}
```

### Replay Attack Prevention

The timestamp in `X-Webhook-Timestamp` should be validated to prevent replay attacks. Reject requests with timestamps older than 5 minutes:

```javascript
function isRecentTimestamp(timestamp) {
  const now = Date.now();
  const age = now - parseInt(timestamp);
  return age < 5 * 60 * 1000; // 5 minutes
}
```

## Retry Policy

Failed webhook deliveries are automatically retried with exponential backoff. This ensures transient network issues don't cause missed notifications.

### Default Retry Behavior

| Attempt | Delay | Total Elapsed |
|---------|-------|---------------|
| 1 | Immediate | 0s |
| 2 | 1 second | 1s |
| 3 | 2 seconds | 3s |
| 4 | 4 seconds | 7s |

**Default Configuration:**
- **Max retries:** 3
- **Initial delay:** 1000ms
- **Backoff multiplier:** 2x
- **Max delay:** 60000ms (1 minute)

### Custom Retry Policy

You can configure custom retry policies per webhook:

```json
{
  "name": "Critical Alerts",
  "url": "https://api.example.com/webhooks/critical",
  "events": ["instance.down"],
  "retryPolicy": {
    "maxRetries": 5,
    "initialDelayMs": 2000,
    "backoffMultiplier": 2,
    "maxDelayMs": 300000
  }
}
```

### Dead Letter Queue

After all retries are exhausted, the delivery moves to **dead letter** status. Dead letter deliveries can be:

- Viewed in the webhook delivery history (UI or API)
- Manually retried via the UI or API
- Used for alerting on persistent failures

```bash
# View webhook deliveries (including dead letters)
curl -b cookies.txt -c cookies.txt http://localhost:3001/api/webhooks/{id}/deliveries

# Manually retry a dead letter delivery
curl -b cookies.txt -c cookies.txt -X POST http://localhost:3001/api/webhooks/deliveries/{deliveryId}/retry
```

### Storage Failures Before Delivery

Every delivery is written to storage before the HTTP request is sent, and the retry processor works from those rows. If storage is unavailable when an event fires (the subscribed-webhook lookup or the delivery write fails), the event is held in an in-memory buffer instead of being dropped:

- The buffer is retried with exponential backoff: 1 second, doubling on each failed attempt, capped at 1 minute.
- Once storage recovers, buffered events are dispatched in the order they fired, with their original timestamps. Events raised while the buffer is non-empty are queued behind it, and a retry waits for any dispatch that was already in flight when the outage began, so for example an `instance.up` is never delivered before the `instance.down` that preceded it.
- If one webhook's delivery row was written and another's was not, only the missing one is retried. If a write failed ambiguously (the row may have been stored), the retry checks the webhook's 100 most recent deliveries for the same payload ID before writing again. If more than 100 newer deliveries for that webhook were written in the meantime (heavy concurrent traffic), an ambiguously written row can fall outside that window and the event can be delivered twice.
- The buffer holds at most 1,000 events. When it is full the oldest event is dropped and an error is logged.
- The buffer lives in process memory. Events still buffered when the process stops or restarts are lost (a warning with the count is logged on shutdown).

`GET /api/webhooks/stats/retry-queue` reports `bufferedEvents` (currently held in the buffer) and `droppedEvents` (dropped because the buffer was full, since the process started). The same endpoint reads storage, so it may fail while storage is down; the dispatcher logs each buffered and dropped event.

### Success Criteria

A webhook delivery is considered successful when:
- HTTP response status is 2xx (200-299)
- Response received within timeout (default: 30 seconds)

Server errors (5xx), `429 Too Many Requests`, timeouts and network errors are retried with the policy above. Other client errors (4xx) and redirects (3xx) fail immediately: the receiver rejected the request, so sending it again would fail the same way.

A `429` waits at least as long as the receiver's `Retry-After` header (capped at 10 minutes) and does not count toward `maxRetries`. A delivery still rate-limited after 1 hour fails.

A retried PagerDuty trigger is skipped if the recovery event for its condition (for example `instance.up` for `instance.down`) was already delivered to the same webhook. Within one BetterDB process, PagerDuty sends for one webhook and incident go out one at a time, so a trigger retry queued behind its recovery sees the recovery and is skipped. The reverse also holds: a retried recovery is skipped if a newer trigger for the same incident was already delivered, so it cannot close an incident that is live again. This is best effort: sends are not serialized across replicas, and a stored delivery is only checked when its retry runs, so in rare cases PagerDuty can still receive the two out of order and the incident has to be resolved by hand.

## Per-Webhook Configuration

Each webhook can be individually configured with custom delivery settings, alert behavior, and thresholds. This enables different notification channels to have different sensitivity levels.

### Delivery Configuration

Control how webhook requests are sent:

```json
{
  "name": "Slow Endpoint",
  "url": "https://slow-api.example.com/webhook",
  "events": ["instance.down"],
  "deliveryConfig": {
    "timeoutMs": 60000,
    "maxResponseBodyBytes": 50000
  }
}
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `timeoutMs` | integer | 30000 | Request timeout in milliseconds (1000-120000) |
| `maxResponseBodyBytes` | integer | 10000 | Max response body to store (1000-100000) |

### Alert Configuration

Control hysteresis for the events with [per-webhook thresholds](#threshold-based-events). The other threshold events use the fixed factor 0.9:

```json
{
  "name": "Sensitive Alerts",
  "url": "https://api.example.com/webhook",
  "events": ["memory.critical"],
  "alertConfig": {
    "hysteresisFactor": 0.95
  }
}
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `hysteresisFactor` | number | 0.9 | Recovery threshold = trigger x factor (0.5-0.99) |

**How hysteresis works:**
- Alert fires when metric crosses threshold
- Alert clears when metric drops below `threshold x hysteresisFactor`
- Example: 90% threshold with 0.9 factor -> clears at 81%
- Lower factor = wider buffer = fewer false re-triggers

### Custom Thresholds

Override default alert thresholds per webhook. This enables different notification channels for different severity levels:

```json
{
  "name": "Early Warning - Slack",
  "url": "https://hooks.slack.com/services/...",
  "payloadFormat": "slack",
  "events": ["memory.critical", "connection.critical"],
  "thresholds": {
    "memoryCriticalPercent": 75,
    "connectionCriticalPercent": 70
  }
}
```

```json
{
  "name": "Critical - PagerDuty",
  "url": "https://events.pagerduty.com/v2/enqueue",
  "payloadFormat": "pagerduty",
  "routingKey": "YOUR_32_CHARACTER_INTEGRATION_KEY",
  "events": ["memory.critical", "connection.critical"],
  "thresholds": {
    "memoryCriticalPercent": 95,
    "connectionCriticalPercent": 95
  }
}
```

| Field | Type | Default | Applies To |
|-------|------|---------|------------|
| `memoryCriticalPercent` | integer | 90 | `memory.critical` |
| `connectionCriticalPercent` | integer | 90 | `connection.critical` |
| `complianceMemoryPercent` | integer | 80 | `compliance.alert` |
| `slowlogCount` | integer | 100 | `slowlog.threshold` (new entries in 5 minutes) |
| `replicationLagSeconds` | integer | 10 | `replication.lag` |
| `latencySpikeMs` | integer | 0 | Currently has no effect |
| `connectionSpikeCount` | integer | 0 | Currently has no effect |

**Notes:**
- Thresholds only apply to events the webhook subscribes to
- `memory.critical`, `connection.critical`, `slowlog.threshold`, `replication.lag` and `compliance.alert` keep alert state per webhook, so one webhook recovering does not affect others. The other threshold events keep one state that every subscribed webhook shares (see [Alert State Tracking](#alert-state-tracking))

### Full Configuration Example

```json
{
  "name": "Production Critical Alerts",
  "url": "https://alerts.example.com/betterdb",
  "secret": "CHANGE_ME",
  "enabled": true,
  "events": ["instance.down", "instance.up", "memory.critical", "connection.critical"],
  "headers": {
    "X-Team": "database"
  },
  "retryPolicy": {
    "maxRetries": 5,
    "initialDelayMs": 2000,
    "backoffMultiplier": 2,
    "maxDelayMs": 300000
  },
  "deliveryConfig": {
    "timeoutMs": 10000,
    "maxResponseBodyBytes": 5000
  },
  "alertConfig": {
    "hysteresisFactor": 0.85
  },
  "thresholds": {
    "memoryCriticalPercent": 95,
    "connectionCriticalPercent": 90
  }
}
```

## Rate Limiting & Hysteresis

To prevent alert fatigue from metrics oscillating around thresholds, BetterDB implements **hysteresis**:

### How Hysteresis Works

- Alert **fires** when metric exceeds threshold
- Alert **clears** only when metric drops below 90% of threshold
- This creates a 10% "buffer zone" to prevent rapid on/off alerts

**Example:** Memory alert at 90% threshold
- Alert fires when memory reaches **90%**
- Alert clears when memory drops below **81%** (90% × 0.9)
- If memory oscillates between 89% and 91%, alert fires once and stays active

### Alert State Tracking

BetterDB maintains alert state in memory using an LRU cache:
- **Max alerts:** 10,000 by default. Raise it for large fleets with the `WEBHOOK_ALERT_STATE_MAX` environment variable.
- **Per-webhook entries:** `memory.critical`, `connection.critical`, `slowlog.threshold`, `replication.lag` and `compliance.alert` keep one entry per event × connection × webhook, so each webhook fires and recovers on its own threshold.
- **Shared entries:** the other events that keep alert state share one entry among all subscribed webhooks: `metric_forecast.limit` per connection × metric, `scaling_readiness.low` per connection, `kv_cache.hit_rate_low` per LMCache engine × model, and `kv_cache.eviction_risk` per connection × reason. When that entry fires, the alert goes to the enabled webhooks subscribed to the event that are scoped to the alert's connection, and to those with no connection (see [Via Web UI](#via-web-ui)). `compliance.alert` also keeps one OTLP entry per connection.
- **TTL:** 24 hours. A condition that is still breached after a day re-fires once as a reminder.
- **Eviction:** Oldest alerts evicted if limit exceeded; an evicted alert that is still breached re-fires on the next poll

### Threshold-Based Events

These events take their threshold from each webhook, and use the webhook's `alertConfig.hysteresisFactor`:

| Event | Default Threshold | Config Key |
|-------|-------------------|------------|
| `memory.critical` | 90% | `memoryCriticalPercent` |
| `connection.critical` | 90% | `connectionCriticalPercent` |
| `slowlog.threshold` (Pro) | 100 new entries in 5 minutes | `slowlogCount` |
| `replication.lag` (Pro) | 10 seconds | `replicationLagSeconds` |
| `compliance.alert` (Enterprise) | 80% | `complianceMemoryPercent` |

See [Custom Thresholds](#custom-thresholds) for per-webhook configuration.

These events take their threshold from elsewhere, and always use the factor 0.9. A webhook's `thresholds` and `alertConfig` do not change them:

| Event | Threshold | Fires when the value |
|-------|-----------|----------------------|
| `metric_forecast.limit` (Pro) | The forecast's alert threshold (time to the ceiling) | Drops to or below it |
| `scaling_readiness.low` (Pro) | The connection's alert threshold on the Scaling Readiness page | Drops to or below it |
| `kv_cache.hit_rate_low` (Pro) | The connection's threshold on the KV Cache page | Drops to or below it |

These fire when the value drops, and the alert re-arms above `threshold x 1.1`. `latency.spike` and `connection.spike` have no hysteresis: each anomaly of that kind that sends a webhook sends one event. On a cluster, spikes on most nodes are grouped into one cluster-wide finding that sends one event, which also reaches webhooks scoped to the affected nodes (see [Spikes on most of a cluster](anomaly-detection.md#spikes-on-most-of-a-cluster)). Grouped member findings send none.

### Non-Threshold Events

These events fire immediately without hysteresis:

- `instance.down` / `instance.up` (state change events)
- `client.blocked` (each occurrence)
- `anomaly.detected` (each detection, except `command_p99`, `retry_amplification`, `replication_divergence` and `placement_action`, which have their own events, and `placement_rollback`, which sends none)
- `latency.spike` and `connection.spike` (each anomaly of that kind that sends a webhook, with spikes on most nodes of a cluster grouped into one; see [Event Types](#event-types))
- `anomaly.sequence.detected` (each recorded sequence match)
- `acl.violation` (each violation)
- `audit.policy.violation` (each violation)
- `acl.modified` (each change)
- `config.changed` (each change)
- `kv_cache.eviction_risk` (once per connection and reason, again after the condition clears)

Every other event fires on each occurrence, or follows the rule described in its own section above.

`writes.rejected` fires immediately; `writes.recovered` waits for a 60s quiet window (see [writes.rejected / writes.recovered](#writesrejected--writesrecovered) above).

## API Reference

### List Webhooks

```bash
GET /api/webhooks
```

Returns all webhooks for the current instance with secrets redacted.

**Response:**
```json
[
  {
    "id": "550e8400-e29b-41d4-a716-446655440000",
    "name": "Production Alerts",
    "url": "https://api.example.com/webhooks",
    "secret": "whsec_abc1***",
    "enabled": true,
    "events": ["instance.down", "instance.up"],
    "headers": {},
    "retryPolicy": {
      "maxRetries": 3,
      "backoffMultiplier": 2,
      "initialDelayMs": 1000,
      "maxDelayMs": 60000
    },
    "payloadFormat": "generic",
    "createdAt": 1706457600000,
    "updatedAt": 1706457600000
  }
]
```

### Create Webhook

```bash
POST /api/webhooks
Content-Type: application/json

{
  "name": "Production Alerts",
  "url": "https://api.example.com/webhooks/betterdb",
  "secret": "your-secret-key",
  "events": ["instance.down", "instance.up", "memory.critical"],
  "enabled": true,
  "payloadFormat": "generic",
  "headers": {
    "X-Custom-Header": "value"
  },
  "retryPolicy": {
    "maxRetries": 5,
    "initialDelayMs": 2000,
    "backoffMultiplier": 2,
    "maxDelayMs": 300000
  }
}
```

`payloadFormat` is one of `generic` (default), `slack`, `discord`, `pagerduty`, `teams` or `google_chat`. For `pagerduty`, also send `routingKey`, the 32-character Events API v2 integration key (see [PagerDuty](#pagerduty)).

**Response:** `201 Created` with webhook object (secret and routing key redacted)

**Validation:**
- URL must be a valid `http://` or `https://` URL
- `payloadFormat` must be one of the six formats above
- `routingKey` is required when `payloadFormat` is `pagerduty`, and any `routingKey` sent must be 32 letters and digits (`400` otherwise)
- A `pagerduty` webhook on `events.pagerduty.com` or `events.eu.pagerduty.com` must use `https://`
- Events must be valid webhook event types
- Events must match your license tier (403 if attempting to subscribe to locked events)
- Restricted headers (`Host`, `Content-Length`, `Transfer-Encoding`, `Connection` and `Upgrade`) are accepted when you save the webhook, but left out of every delivery

### Update Webhook

```bash
PATCH /api/webhooks/{id}
Content-Type: application/json

{
  "name": "Updated Name",
  "enabled": false,
  "events": ["instance.down"]
}
```

**Response:** `200 OK` with updated webhook object

### Delete Webhook

```bash
DELETE /api/webhooks/{id}
```

**Response:** `204 No Content`

**Note:** Deleting a webhook also deletes all associated delivery history.

### Test Webhook

```bash
POST /api/webhooks/{id}/test
```

Sends a test payload to verify connectivity. Uses the first subscribed event type or `instance.down` as fallback.

**Response:**
```json
{
  "success": true,
  "statusCode": 200,
  "responseBody": "OK",
  "durationMs": 145,
  "payloadFormat": "generic",
  "renderedPayload": { "...": "the request body that was sent" }
}
```

`payloadFormat` is the format used and `renderedPayload` is the body that was sent, also when the test fails. For PagerDuty the integration key in `renderedPayload` is masked. A test whose request fails (network error, timeout, a blocked address) adds `error`; one that gets an HTTP error status returns `statusCode` and `responseBody` instead. PagerDuty webhooks also return `testIncidentResolved` when the resolve was attempted (see [PagerDuty](#pagerduty)).

### Get Webhook Deliveries

```bash
GET /api/webhooks/{id}/deliveries?limit=50&offset=0
```

**Response:**
```json
[
  {
    "id": "del-550e8400-e29b-41d4-a716-446655440000",
    "webhookId": "550e8400-e29b-41d4-a716-446655440000",
    "eventType": "instance.down",
    "status": "success",
    "statusCode": 200,
    "responseBody": "OK",
    "attempts": 1,
    "durationMs": 145,
    "createdAt": 1706457600000,
    "completedAt": 1706457600145
  }
]
```

**Delivery Status Values:**
- `pending` - Queued for delivery
- `success` - Delivered successfully (2xx response)
- `retrying` - Failed, will retry
- `dead_letter` - All retries exhausted
- `failed` - Permanent failure (not retryable)

### Retry Failed Delivery

```bash
POST /api/webhooks/deliveries/{deliveryId}/retry
```

Manually retry a failed or dead letter delivery.

**Response:** `202 Accepted` with message "Retry queued"

### Get Allowed Events

```bash
GET /api/webhooks/allowed-events
```

Returns webhook events allowed for your current license tier.

**Response:**
```json
{
  "tier": "pro",
  "allowedEvents": [
    "instance.down",
    "instance.up",
    "memory.critical",
    "connection.critical",
    "client.blocked",
    "writes.rejected",
    "writes.recovered",
    "slowlog.threshold",
    "replication.lag",
    "cluster.failover",
    "anomaly.detected",
    "latency.spike",
    "connection.spike"
  ],
  "lockedEvents": [
    "acl.violation",
    "acl.modified",
    "config.changed",
    "audit.policy.violation",
    "compliance.alert",
    "cve.kev_detected"
  ]
}
```

`allowedEvents` is shortened here. A Pro license gets every Community and Pro event listed under [Event Types](#event-types).

### Get Retry Queue Stats

```bash
GET /api/webhooks/stats/retry-queue
```

**Response:**
```json
{
  "pendingRetries": 5,
  "nextRetryTime": 1706457665000,
  "bufferedEvents": 0,
  "droppedEvents": 0
}
```

## Receivers on a Private Network

By default BetterDB only delivers webhooks to public addresses. In production (`NODE_ENV=production`, which the Docker image and the Helm chart set) a webhook URL is rejected when it points at a private, loopback or link-local address, or at a hostname that resolves to one. This protects against server-side request forgery (SSRF): without it, anyone who can create a webhook could make BetterDB call services on its own network.

A self-hosted BetterDB often needs to reach a receiver on that network: an alert relay in the same Kubernetes cluster, an n8n instance, a self-hosted chat server. Two environment variables allow specific private targets. Both are empty by default.

| Variable | Meaning |
| --- | --- |
| `WEBHOOK_ALLOWED_PRIVATE_CIDRS` | Comma-separated IPv4/IPv6 CIDRs, e.g. `10.244.0.0/16,10.96.0.0/12`. A webhook address inside one of them is accepted even though it is private. |
| `WEBHOOK_ALLOWED_PRIVATE_HOSTS` | Comma-separated hostnames, exact (`relay.internal`) or suffix wildcards (`*.svc.cluster.local`). A URL whose hostname matches may resolve to a private address. |

The same allowlist applies when a webhook is created, updated, tested and on every delivery and retry, so a webhook that saves also delivers.

### Examples

**Kubernetes**, by Service DNS name (the Helm chart values render the same variables):

```yaml
# values.yaml
webhooks:
  allowedPrivateHosts: ["*.svc.cluster.local"]
```

**Kubernetes**, by pod and Service CIDR:

```yaml
# values.yaml
webhooks:
  allowedPrivateCidrs: ["10.244.0.0/16", "10.96.0.0/12"]
```

**Docker**, a receiver on the default bridge network:

```bash
docker run -e WEBHOOK_ALLOWED_PRIVATE_CIDRS=172.17.0.0/16 ... betterdb/monitor
```

### Rules

- **Metadata and link-local addresses stay blocked.** `169.254.0.0/16`, `fe80::/10`, `fd00:ec2::254`, `100.100.100.200` and `192.0.0.192` can never be allowed. A CIDR that overlaps one of them (for example `0.0.0.0/0`, `169.254.0.0/16`, or the whole `100.64.0.0/10` or `fd00::/8` range) is refused at startup; list narrower ranges instead.
- **Loopback needs its own CIDR.** `127.0.0.0/8`, `::1` and `0.0.0.0/8` are accepted only when listed as a CIDR, and never through a hostname pattern, so a webhook cannot reach BetterDB's own API or a sidecar by accident. Use the IP literal (`http://127.0.0.1:9000/hook`); the name `localhost` stays rejected.
- **The allowlist applies in every environment.** Without one, `localhost` and `127.x.x.x` are allowed when `NODE_ENV` is not `production`. Once either variable is set, that exception no longer applies and loopback must be listed like any other private range.
- **A typo fails startup.** An invalid CIDR or hostname pattern stops BetterDB from starting with an error naming the entry. `*` alone is not a valid hostname pattern.
- **Ignored in cloud mode.** With `CLOUD_MODE` set, both variables are ignored and a warning is logged at startup.
- **Shrinking the allowlist blocks existing webhooks.** Deliveries to a target that is no longer allowed fail with `Webhook URL resolves to a blocked address` and are recorded as failed deliveries.

### Security Considerations

- Anyone who can create a webhook can make BetterDB send a POST request to anything in the allowlist. List the narrowest CIDR or hostname that works.
- Allow a hostname only when you control its DNS, such as cluster DNS or a private zone. Whoever controls the DNS for an allowed name decides which private address it reaches. BetterDB checks the address it actually connects to and does not follow redirects, so a name that changes its answer between the check and the request (DNS rebinding) is still held to the allowlist.

## Automatic Disabling

BetterDB checks the health of every webhook on every connection, and of webhooks with no connection. It checks once at startup and then every 5 minutes.

The check reads the webhook's last 100 deliveries. It keeps the finished ones from the last 24 hours, or from the last time the webhook was saved if that is later. Finished means `success`, `failed` or `dead_letter`. Deliveries still `pending` or `retrying` do not count.

An enabled webhook is disabled when either rule holds:

- 5 deliveries in the window ended `failed` since the last successful one. These are permanent failures, such as a 4xx response or a redirect. A `dead_letter` delivery neither counts towards the 5 nor resets the count.
- At least 10 deliveries have finished in the window and fewer than 50% of them succeeded. Here `failed` and `dead_letter` both count as unsuccessful.

An outage of the receiver ends deliveries as `dead_letter`, so it never adds to the 5 in a row. It does count against the success rate. On a busy webhook, an outage long enough to fill more than half of the last 100 finished deliveries disables it.

If the deliveries cannot be read, or the webhook was saved while the check ran, the webhook is left alone until the next check.

A disabled webhook stays off until an admin turns it back on. Turning it on, or saving any other change, starts a fresh window, so failures from before the save do not disable it again.

## Troubleshooting

### Webhook Not Firing

**Check webhook configuration:**

1. Verify webhook is **enabled** (`enabled: true`). BetterDB turns off a webhook whose deliveries keep failing. See [Automatic Disabling](#automatic-disabling).
2. Confirm you're subscribed to the event type
3. Check your license tier includes the event:
   ```bash
   curl -b cookies.txt -c cookies.txt http://localhost:3001/api/webhooks/allowed-events
   ```
4. Review delivery history for errors:
   ```bash
   curl -b cookies.txt -c cookies.txt http://localhost:3001/api/webhooks/{id}/deliveries
   ```

**Check event is being triggered:**

- For `memory.critical`, verify memory is actually exceeding 90%
- For `anomaly.detected`, ensure anomaly detection is enabled (Pro tier required)
- For threshold events, remember hysteresis: alert fires once and won't re-fire until recovery

**Verify endpoint reachability:**

```bash
# Test webhook connectivity
curl -b cookies.txt -c cookies.txt -X POST http://localhost:3001/api/webhooks/{id}/test
```

### Signature Verification Failing

**Common issues:**

1. **Using parsed JSON instead of raw body**
   - Solution: Use raw body string for signature verification
   - Express.js: `express.raw({ type: 'application/json' })`
   - Flask: `request.get_data(as_text=True)`

2. **Timestamp not included in signed payload**
   - Correct format: `timestamp + "." + payload`
   - Example: `1706457600000.{"event":"instance.down",...}`

3. **Secret mismatch**
   - Verify secret matches exactly (no trailing whitespace)
   - Check secret wasn't redacted when retrieving webhook details
   - Updates that send back the redacted secret from a GET response (for example `whsec_abcd***`) keep the stored secret. Older versions saved the redacted value instead, so a webhook edited in the web UI before this fix may now sign with `whsec_abcd***`; set the secret again to recover

4. **Character encoding issues**
   - Ensure UTF-8 encoding for all strings
   - Use `Buffer.from(str, 'utf8')` in Node.js

**Debug signature generation:**

```javascript
console.log('Timestamp:', req.headers['x-webhook-timestamp']);
console.log('Payload:', req.body.toString());
console.log('Signed payload:', `${timestamp}.${payload}`);
console.log('Expected signature:', expectedSig);
console.log('Received signature:', signature);
```

### Too Many Alerts

**Threshold oscillation:**

- Hysteresis prevents rapid on/off, but sustained oscillation will still alert
- Solution: Adjust thresholds to appropriate levels for your workload
- For advanced alerting logic, consider using Prometheus + Alertmanager

**Alert not clearing:**

- Alerts use 10% hysteresis - metric must drop significantly below threshold
- Example: 90% memory alert clears at 81%, not 89%
- Check if metric is genuinely recovering

**Multiple webhook subscriptions:**

- If multiple webhooks subscribe to the same event, all will fire
- Review webhook configuration to avoid duplicates

### High Delivery Latency

**Network issues:**

- Check network connectivity between BetterDB and your endpoint
- Consider using a webhook relay service for reliability
- Verify your endpoint responds quickly (< 5 seconds recommended)

**Timeout configuration:**

- Default timeout: 30 seconds
- Long-running endpoints may need optimization
- Consider async processing: return 200 immediately, process in background

**Retry backlog:**

- Check retry queue stats: `GET /api/webhooks/stats/retry-queue`
- High pending retries indicate delivery issues
- Review dead letter queue for patterns

### SSRF Security Error

BetterDB blocks private IP addresses to prevent SSRF attacks:

**Blocked in production:**
- `localhost`, `127.0.0.1`, `0.0.0.0`
- Private IP ranges: `10.x.x.x`, `172.16-31.x.x`, `192.168.x.x`
- Link-local: `169.254.x.x`
- IPv6 private ranges

**Allowed in development:**
- `localhost` and `127.x.x.x` are allowed when `NODE_ENV !== 'production'` and no private-network allowlist is set

**Solution:**
- For a receiver on your own network (same Kubernetes cluster, VPC or Docker network), allow it with `WEBHOOK_ALLOWED_PRIVATE_CIDRS` or `WEBHOOK_ALLOWED_PRIVATE_HOSTS`; see [Receivers on a Private Network](#receivers-on-a-private-network)
- Otherwise use public endpoints or a reverse proxy
- For testing, set `NODE_ENV=development`

### Delivery History Missing

**Memory storage:**
- `STORAGE_TYPE=memory` loses delivery history on restart
- Consider PostgreSQL for persistent storage

**Retention limits:**
- Memory adapter keeps last 1000 deliveries per webhook
- PostgreSQL has no artificial limits

**Pruning:**
- Old deliveries can be manually pruned via API
- Configure retention policies as needed

## Integration Examples

### Slack

Create a Slack app, enable **Incoming Webhooks** and add one to a channel, then:

```bash
curl -b cookies.txt -c cookies.txt -X POST http://localhost:3001/api/webhooks \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Slack Notifications",
    "url": "https://hooks.slack.com/services/YOUR/SLACK/WEBHOOK",
    "payloadFormat": "slack",
    "events": ["instance.down", "memory.critical"],
    "enabled": true
  }'
```

### PagerDuty

In PagerDuty open the service, then **Integrations → Add an integration → Events API v2**, and copy the 32-character **Integration Key**. Pass it as `routingKey` (the URL is the same for every service; use `https://events.eu.pagerduty.com/v2/enqueue` for an EU account):

```bash
curl -b cookies.txt -c cookies.txt -X POST http://localhost:3001/api/webhooks \
  -H "Content-Type: application/json" \
  -d '{
    "name": "PagerDuty Incidents",
    "url": "https://events.pagerduty.com/v2/enqueue",
    "payloadFormat": "pagerduty",
    "routingKey": "YOUR_32_CHARACTER_INTEGRATION_KEY",
    "events": ["instance.down", "instance.up", "writes.rejected", "writes.recovered", "memory.critical"],
    "enabled": true
  }'
```

How events map to incidents:

- Every event carries a `dedup_key` of the form `betterdb:<connectionId>:<event>` (anomalies add the metric: `betterdb:<connectionId>:anomaly.detected:<metricType>`). PagerDuty folds repeats of the same condition into the open incident instead of paging again.
- Recovery events **resolve** the incident their opener raised, through the same key: `instance.up` resolves `instance.down`, `writes.recovered` resolves `writes.rejected`, `failover.completed` resolves `failover.started`, `replication.recovered` resolves `replication.divergence`, `scale.recommendation_cleared` resolves `scale.recommended`. Divergence keys also include the replica address, so each diverging replica gets its own incident and is resolved only when that replica recovers. Subscribe to both events of a pair to get auto-resolve.
- Some incidents have to be resolved by hand, because no recovery event is sent:
  - `replication.recovered` is sent only when the replica catches up. If the replica disappears from the primary's `INFO` (restarted or replaced), the primary is demoted, or a topology change retires the pair, BetterDB closes the divergence without an event. Until you resolve the incident in PagerDuty, it also absorbs the next divergence on that replica.
  - `failover.completed` resolves `failover.started` only when the same connection sees both. For a connection pinned to one node, the demoted node's incident stays open until that node is promoted again.
- Severity is `critical`, `error`, `warning` or `info` per event (for example `instance.down` and `data.loss.detected` are `critical`, `replication.lag` is `error`, `latency.spike` is `warning`). Events that grade themselves (`anomaly.detected`, `writes.rejected`, `cluster.demoted.writes`) use their own `severity`.
- `summary` is the event message, `source` is `host:port`, `custom_details` holds the full event data, and the incident links back to BetterDB when `FRONTEND_URL` is set.
- `config.changed` and `acl.modified` (Enterprise) are sent to PagerDuty's [Change Events API](https://developer.pagerduty.com/docs/events-api-v2/send-change-events/) instead (`/v2/change/enqueue` on the same host). They appear on the service's timeline next to the incidents they may explain, and never page anyone. When the webhook URL is not PagerDuty's own `/v2/enqueue` (for example a relay), they are sent as `info` alerts.

`POST /webhooks/:id/test` on a PagerDuty webhook sends an `info` event on a separate test key (`betterdb:test:<webhookId>`) and then attempts to resolve it, so a test never touches a real incident. `testIncidentResolved` reports whether that resolve was accepted. The resolve is attempted after a 2xx, a 5xx or a timeout. It is skipped when the request never reached PagerDuty or was rejected with a 4xx (including 429). If `testIncidentResolved` is `false`, the test incident may still be open on the test key; the next successful test closes it.

When editing a webhook, `''`, `null` or the stored value's own redacted form (exactly what a GET returns, for example `whsec_abcd***` or `R012***`) for `secret` and `routingKey` mean "keep the stored value". Any other value is treated as new: a `secret` is saved as sent, and a `routingKey` must be a valid key. Switching a webhook to the PagerDuty format replaces a Slack, Discord, Teams or Google Chat URL with the PagerDuty endpoint; a custom relay URL is kept, with a warning that the integration key is sent to it. Use an `https://` relay URL: the PagerDuty body, including the integration key, is sent in the request.

The routing key is redacted in API responses (`R012***`). Sending that same redacted value back in an update keeps the stored key, as it does for `secret`.

### Discord

**Channel Settings → Integrations → Webhooks → New Webhook**, then:

```bash
curl -b cookies.txt -c cookies.txt -X POST http://localhost:3001/api/webhooks \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Discord Alerts",
    "url": "https://discord.com/api/webhooks/YOUR/DISCORD/WEBHOOK",
    "payloadFormat": "discord",
    "events": ["instance.down", "instance.up"],
    "enabled": true
  }'
```

### Microsoft Teams

Microsoft is retiring Office 365 connectors in Teams, so create the webhook with **Workflows**: in the channel, **⋯ → Workflows → Post to a channel when a webhook request is received**, finish the wizard and copy the URL it shows (it looks like `https://….logic.azure.com/workflows/…` or `https://….api.powerplatform.com/…/workflows/…`). Then:

```bash
curl -b cookies.txt -c cookies.txt -X POST http://localhost:3001/api/webhooks \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Teams Notifications",
    "url": "https://prod-00.westus.logic.azure.com:443/workflows/YOUR/WORKFLOW/URL",
    "payloadFormat": "teams",
    "events": ["memory.critical", "connection.critical"],
    "enabled": true
  }'
```

The body is a message with one Adaptive Card (version 1.4) attachment, the format the Workflows template posts to the channel. The card title is coloured by severity (green for recovery events) and lists event, instance, metric, value/baseline and time. Existing `*.webhook.office.com` incoming webhooks accept the same body.

### Google Chat

In the space, open **Apps & integrations → Webhooks → Add webhook** and copy the URL (`https://chat.googleapis.com/v1/spaces/…/messages?key=…&token=…`). Then:

```bash
curl -b cookies.txt -c cookies.txt -X POST http://localhost:3001/api/webhooks \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Google Chat Alerts",
    "url": "https://chat.googleapis.com/v1/spaces/YOUR_SPACE/messages?key=KEY&token=TOKEN",
    "payloadFormat": "google_chat",
    "events": ["instance.down", "instance.up"],
    "enabled": true
  }'
```

The message has notification `text` plus one `cardsV2` card with event, instance, metric, value/baseline, time and a "View in BetterDB" button. Angle brackets in event text are replaced with `‹ ›`, so a client name or ACL username cannot mention `<users/all>` or add a masked link.

### Custom HTTP Endpoint

```javascript
const express = require('express');
const app = express();

app.post('/webhooks/betterdb', express.json(), (req, res) => {
  const { event, timestamp, instance, data } = req.body;

  console.log(`[${new Date(timestamp).toISOString()}] ${event} on ${instance.host}:${instance.port}`);

  // Custom logic based on event type
  switch (event) {
    case 'instance.down':
      // Send SMS alert
      // Create incident ticket
      break;
    case 'memory.critical':
      // Scale up resources
      // Send email to ops team
      break;
    case 'anomaly.detected':
      // Log to anomaly dashboard
      // Trigger auto-remediation
      break;
  }

  res.status(200).send('OK');
});

app.listen(8080);
```

## Best Practices

### Security

1. **Always use secrets** for production webhooks
2. **Validate signatures** on your endpoint
3. **Check timestamps** to prevent replay attacks
4. **Use HTTPS** for webhook URLs (required in production)
5. **Rotate secrets** periodically

### Reliability

1. **Return 200 quickly** - don't block webhook handler
2. **Process async** - queue work for background processing
3. **Implement retries** on your endpoint for transient failures
4. **Monitor delivery history** for patterns
5. **Set up dead letter alerts** for persistent failures

### Performance

1. **Keep response times < 5 seconds** to avoid timeouts
2. **Use connection pooling** for database operations
3. **Limit payload processing** - only extract needed fields
4. **Cache frequently accessed data** to reduce latency
5. **Consider webhook relay** services for high-volume workloads

### Operational

1. **Test webhooks** before enabling in production
2. **Monitor delivery success rate** via API
3. **Set appropriate retry policies** for your SLA
4. **Document your event handling** logic
5. **Use multiple webhooks** for different alert severities

## Further Reading

- [Configuration Reference](configuration.md) - Webhook-related environment variables
- [Anomaly Detection](anomaly-detection.md) - Understanding anomaly events
- [Prometheus Metrics](prometheus-metrics.md) - Metrics exposed by BetterDB
- [API Documentation](http://localhost:3001/docs) - Complete OpenAPI/Swagger docs
