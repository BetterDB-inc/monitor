---
title: FAQ
nav_order: 7
---

# Frequently Asked Questions

## General

### What's the difference between BetterDB and RedisInsight?

BetterDB is built for **Valkey-first** observability with historical persistence. Key differences:
- **Historical data**: BetterDB persists metrics, slowlogs, and audit trails for days/months
- **Valkey features**: First-class support for COMMANDLOG, SLOT-STATS, and other Valkey-specific features
- **Pattern analysis**: Aggregated slowlog patterns showing "GET user:* is 80% of slow queries"
- **Anomaly detection**: Automatic baseline detection and alerting

### Does BetterDB work with Redis?

Yes! BetterDB is fully compatible with Redis 6.0+. Valkey-specific features gracefully degrade when connected to Redis.

### Is BetterDB open source?

BetterDB follows an **open-core model**:
- Core monitoring features are MIT licensed
- Pro/Enterprise features (anomaly detection, extended retention, etc.) require a license
- See our [pricing page](https://betterdb.com/pricing) for details

## Technical

### How much overhead does BetterDB add?

BetterDB is designed for minimal overhead:
- Monitoring uses read-only commands (INFO, SLOWLOG, CLIENT LIST, etc.). Commands that change the server are sent only by features you turn on and approve, such as Actions, bulk delete and cache proposals, and by resets you run yourself from the CLI or the API, such as `SLOWLOG RESET`; see [Commands that change data or server state](minimum-acl.md#commands-that-change-data-or-server-state)
- Default poll interval: 1 second for metrics, 60 seconds for client snapshots
- Benchmarked at <0.5% CPU overhead on typical workloads
- Uses a dedicated connection (doesn't consume application pool)

### What data does BetterDB persist?

Depending on your tier and storage backend:
- Slowlog entries and patterns
- ACL audit trail events
- Client connection snapshots
- Anomaly detection events
- Key analytics snapshots (Pro+)

### Can I use BetterDB with a Redis/Valkey cluster?

Yes! BetterDB automatically detects cluster mode and:
- Discovers all nodes in the cluster
- With [auto-registration](cluster-auto-registration.md) on, collects each node's history. Without it, the Dashboard and client history cover the node you connect to. Key Analytics still reads every primary, and so do the per-node checks of anomaly detection, but its baselines cover only the node you connect to. The Cluster page reads the other nodes live
- Shows cluster topology and slot distribution
- Tracks slot migrations

### What ports does BetterDB need?

- **Inbound HTTP**: Your configured PORT (default 3001). The web UI, the API, the Prometheus scrape endpoint and the OTLP receivers all use it
- **Outbound to Valkey/Redis**: The host and port of each connection (`DB_PORT`, default 6379, for the one set by `DB_HOST`). For a cluster, also every node at the address and port it announces in `CLUSTER NODES`. For Sentinel, the Sentinel port (usually 26379) and every primary and replica at the address Sentinel reports
- **Outbound to storage**: The port in `STORAGE_URL` (5432 by default for PostgreSQL; HTTPS for a hosted Turso database)
- **Outbound HTTPS to www.betterdb.com**: License validation and update checks. They run at start and then regularly, also without a license key. They stop only in offline mode: an offline license, and no license key, neither `BETTERDB_LICENSE_KEY` nor one activated in the UI. See [Offline licenses](offline-licenses.md)
- **Browser access to betterdb.com**: Google and GitHub sign-in sends the browser to the sign-in page at `AUTH_BROKER_URL`. The default, betterdb.com, redirects to www.betterdb.com, and from there to Google or GitHub. Set `AUTH_BROKER_DISABLED=true` to turn it off
- **Outbound HTTPS to eu.i.posthog.com**: Anonymous telemetry, from the server and from the browser. Set `BETTERDB_TELEMETRY=false` to turn it off
- **Outbound HTTPS for the CVE scan**: NVD (`services.nvd.nist.gov`), GitHub security advisories (`api.github.com`), CISA KEV (`www.cisa.gov`), FIRST EPSS (`api.first.org`) and MITRE CVE (`cveawg.mitre.org`). Set `CVE_ENABLED=false` to turn the scan off
- **Outbound to your receivers**: The URLs of your webhooks, and your OpenTelemetry collector if `OTEL_EXPORTER_OTLP_ENDPOINT` is set
- **Outbound to other services you use**: On Kubernetes, the API server, to read the memory limits of the monitored pods and, with `hyperspikeOperator.enabled`, the operator's resources. In the AI image, Ollama at `OLLAMA_BASE_URL`. For a connection through an SSH tunnel, the SSH host

## Deployment

### Can I run multiple BetterDB instances?

Yes, for example one per environment or per team. Give each one its own storage database and its own set of Valkey connections. Your license terms apply.

Running several instances against the **same** storage database or the **same** Valkey connections is not supported. Every instance runs its own collectors (client snapshots, ACL audit, slowlog, anomaly detection, webhooks), so two instances sharing a database would record every sample twice, fire every alert twice, and race each other when they aggregate history.

### Does BetterDB support high availability?

For the self-hosted version, run a single instance and rely on your platform to restart it:
- Monitoring history, connections, users and settings live in PostgreSQL, so a restarted or rescheduled instance resumes where it left off (collectors catch up from their last stored position)
- Use a Kubernetes Deployment with one replica, or an equivalent restart policy, and `/api/health/live` for liveness checks
- Back up PostgreSQL as described below
- Keep the data directory (`/app/data` in Docker, `BETTERDB_DATA_DIR`) on a volume. It holds the license state, the instance id and, unless `AUTH_SECRET` is set, the secret that signs sessions. Without it, every new container or pod, for example on an upgrade, signs everyone out, and a license activated in the UI has to be activated again

Active-active or multi-replica deployments sharing one database are not supported.

### How do I backup BetterDB data?

BetterDB stores all persistent data in your configured storage backend:
- **PostgreSQL**: Use standard pg_dump/pg_restore
- **Memory**: No persistence (data lost on restart)
- **SQLite** (not in the default Docker image): Stop BetterDB and back up the .db file, or copy the `-wal` and `-shm` files next to it as well
- **Turso**: Back up the database where it is hosted

## Troubleshooting

### See our [Troubleshooting Guide](troubleshooting) for common issues.
