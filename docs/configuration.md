---
title: Configuration
nav_order: 2
---

# Configuration Reference

This document provides comprehensive configuration information for BetterDB Monitor.

## Table of Contents

- [Multi-Connection Support](#multi-connection-support)
- [Environment Variables](#environment-variables)
  - [Cluster Auto-Registration](#cluster-auto-registration)
  - [Data Retention](#data-retention)
- [Docker Usage](#docker-usage)
- [HTTP Endpoints](#http-endpoints)
  - [Authenticating API Requests](#authenticating-api-requests)
- [Runtime Settings](#runtime-settings)
- [Container Management](#container-management)

## Multi-Connection Support

BetterDB Monitor supports monitoring multiple Valkey/Redis instances from a single deployment. This enables centralized monitoring of development, staging, and production databases.

### How It Works

1. **Connection Registry**: All database connections are managed through a central registry
2. **Default Connection**: On first startup, a default connection is created from environment variables (`DB_HOST`, `DB_PORT`, etc.)
3. **Connection Scoping**: All data (metrics, audit logs, webhooks, etc.) is isolated per connection using the `X-Connection-Id` header
4. **Prometheus Labels**: All metrics include a `connection` label for filtering (e.g., `betterdb_memory_used_bytes{connection="localhost:6379"}`)

### Managing Connections

#### Via API

```bash
# List all connections
curl -b cookies.txt -c cookies.txt http://localhost:3001/api/connections

# Add a new connection
curl -b cookies.txt -c cookies.txt -X POST http://localhost:3001/api/connections \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Production Redis",
    "host": "prod-redis.example.com",
    "port": 6379,
    "password": "secret"
  }'

# Test a connection before adding
curl -b cookies.txt -c cookies.txt -X POST http://localhost:3001/api/connections/test \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Test",
    "host": "staging-redis.example.com",
    "port": 6379
  }'

# Set a connection as default
curl -b cookies.txt -c cookies.txt -X POST http://localhost:3001/api/connections/{id}/default

# Remove a connection
curl -b cookies.txt -c cookies.txt -X DELETE http://localhost:3001/api/connections/{id}
```

#### Via Web UI

Use the connection selector in the top navigation bar to:

- View all registered connections and their status
- Switch between connections (data displayed is scoped to selected connection)
- Add new connections with the "+" button
- Manage connections (set default, reconnect, delete)

### Memory limit of a connection

A server in a container does not report its memory limit: `total_system_memory` in `INFO` is the RAM of the host the container runs on. The [fork memory check](anomaly-detection.md#fork_memory_risk) needs the limit, since the kernel kills the server at it, long before the host's RAM is used up. So a connection can be told the limit of its node. It is optional, and without one the check is judged against the host's RAM, as before.

- **Web UI:** in **Manage connections**, a connection BetterDB dials itself has a **Memory limit** line. Enter the container's limit in MiB, for example `768`. When none is set but one applies from the seed connection, `DB_MEMORY_LIMIT_BYTES` or the platform, the line shows it and where it comes from. **Override** sets one on the connection, which is used instead until it is cleared. An agent connection takes no limit: its line only shows the one its agent reported, if any. An OTLP push connection and a retired member have no such line.
- **API:** `PATCH /api/connections/{id}/memory-limit` with `{"memoryLimitBytes": 805306368}`, in bytes and at least 1 MiB (`1048576`), so that MiB sent as bytes are refused; `null` clears it. `GET /api/connections` returns the value as `memoryLimitBytes`, and for a connection without one the limit that applies from elsewhere as `inheritedMemoryLimit`, with its `bytes` and `source` (`seed`, `environment` or `platform`). An agent connection is not stored, so a limit for it is refused with `400`.
- **Environment:** `DB_MEMORY_LIMIT_BYTES` gives the limit of the `DB_HOST` connection. A limit set on that connection in the UI or the API is used instead while there is one.

```bash
curl -b cookies.txt -c cookies.txt -X PATCH http://localhost:3001/api/connections/{id}/memory-limit \
  -H "Content-Type: application/json" \
  -d '{"memoryLimitBytes": 805306368}'
```

The limit belongs to the connection it is set on. A node that a cluster or Sentinel connection registered by itself, and a node read through it, uses that connection's limit until it is given one of its own, so one value on the seed covers a cluster whose nodes all have the same limit. A valkey-proxy connection reads its shards as one server with their memory added up, so the fork memory check is not run for it and a limit set on it is not used.

The limit used is, in this order: the one set on the connection (or its seed, or `DB_MEMORY_LIMIT_BYTES`), the one a platform that runs the node reports, and the host's RAM. The OpenEverest plugin reports the limit of each node's pod, from agent 1.11.0 (see [OpenEverest](install/openeverest.md)); a self-hosted Monitor uses it from the release after 0.62.0, and an older one ignores it. In Kubernetes, BetterDB reads the limit of the pod a node runs in when it may read pods (see `POD_MEMORY_LIMIT_LOOKUP` below and [Kubernetes](install/kubernetes.md#memory-limits-of-the-monitored-pods)); this is not done for a connection through an agent or an SSH tunnel. It finds the pod by the node's address: a pod IP, which the nodes of a cluster or Sentinel connection found from the topology have, a pod's name behind a headless Service, or the name of a Service, such as `my-valkey.default.svc.cluster.local`, whose pods all have the same limit. A limit read this way that is below the data the server already holds (`used_memory`) is another container's, such as that of a TCP proxy in front of it, and is neither used nor shown; set the limit on the connection when a proxy stands before the server, since a proxy's limit above that cannot be told apart. Pods are looked for in BetterDB's own namespace only, unless `POD_MEMORY_LIMIT_NAMESPACES` (`podMemoryLimits.namespaces` in the Helm chart) names the namespace Valkey runs in. A limit at or above the host's RAM says that the node has the whole host: the RAM runs out first, so the check is judged against the host's RAM, with the same wording and advice as without a limit. Every `fork_memory_risk` event names what it was judged against.

When no limit is known and `maxmemory` is set to a quarter of the host's RAM or less, the dashboard shows a **Configuration advisory** saying that the check is judged against the host's memory. A dedicated host is rarely given four times its `maxmemory`, and a container sits on a node with many times its share, but it is a guess: a small cache on a large host reads the same, and a container with no `maxmemory` is not noticed. The advisory reads `INFO` only, so it is shown for a connection without `+config|get` too. Setting a limit clears it. The note on a [snapshot retry](actions.md#retry-a-failed-snapshot) proposal goes by the same test, from the next read of the node: a new proposal has no note, and one that is already open keeps it. On a host that is not a container, set it to the host's RAM or above. The advisory is for the connection's own node only, and is not shown for an agent connection, which takes no limit to clear it with.

In BetterDB Cloud, the platform reports the limit of the Valkey instance it provisioned for the workspace.

### Connection-Scoped Requests

When making API requests, include the `X-Connection-Id` header to target a specific connection:

```bash
# Get metrics for a specific connection
curl -b cookies.txt -c cookies.txt -H "X-Connection-Id: prod-conn-id" http://localhost:3001/api/metrics/info

# Get audit logs for a specific connection
curl -b cookies.txt -c cookies.txt -H "X-Connection-Id: staging-conn-id" http://localhost:3001/api/audit/entries
```

If no header is provided, the default connection is used.

### Webhooks and Connections

A webhook belongs to one connection: the one in `X-Connection-Id` when the webhook is created, or the default connection without the header. This is so in the UI and through the API. If no connection exists yet, a webhook created without the header has no connection. It fires for every connection. A webhook with a connection receives the events of that connection only, so to cover several connections, create a webhook on each.

Some events also reach the webhooks of other connections:

- `cluster.failover`, `scale.recommended`, `scale.recommendation_cleared` and the `anomaly.detected` alerts raised for a whole cluster go to the webhooks of every connection of the cluster.
- Spikes on most nodes of a cluster or Sentinel group are grouped into one finding, which goes to the webhooks of the affected nodes.

Other events, `placement.*` among them, stay on the connection they are filed under: for a cluster, the connection you added. Subscribe to `cluster.failover` on that connection's webhook only, or it arrives once per connection. A node that comes back at a new address gets a new connection with no webhook.

```bash
# Create a webhook for the default connection
curl -b cookies.txt -c cookies.txt -X POST http://localhost:3001/api/webhooks \
  -H "Content-Type: application/json" \
  -d '{"name": "Default Alert", "url": "https://...", "events": ["instance.down"]}'

# Create a webhook only for production
curl -b cookies.txt -c cookies.txt -X POST http://localhost:3001/api/webhooks \
  -H "X-Connection-Id: prod-conn-id" \
  -H "Content-Type: application/json" \
  -d '{"name": "Prod Alert", "url": "https://...", "events": ["instance.down"]}'
```

### Cloud: Direct Connection Network Requirements

When using **BetterDB Cloud**, each workspace runs in an isolated container with a restricted outbound network policy. The following port ranges are permitted for direct database connections:

| Port range  | Protocol | Use case                                                                |
| ----------- | -------- | ----------------------------------------------------------------------- |
| `443`       | TCP      | HTTPS/TLS connections                                                   |
| `2000–2999` | TCP      | Managed Redis/Valkey providers that use ports in this range             |
| `6000–6999` | TCP      | Standard Redis/Valkey (6379), TLS (6380), Azure Enterprise (6380), etc. |

A small number of sensitive infrastructure ports within these ranges are blocked (e.g. 2375–2376, 2379–2380, 6443). If your database runs on a port outside these ranges, use the [BetterDB Agent](./agent-connection.md) instead — the agent runs in your own network and connects outbound on port 443, so there are no port restrictions on your side.

> **Tip**: Most managed services (Upstash, Redis Cloud, Aiven) use port 6379 with TLS — enable the **Use TLS** toggle in the connection form and they will work with direct connection.

### Data Isolation

All stored data is isolated by connection:

- Audit trail entries
- Client analytics snapshots
- Slowlog/Commandlog entries
- Anomaly events
- Key analytics snapshots

This means:

- Querying `/audit/entries` with `X-Connection-Id: A` returns only data from connection A
- Prometheus metrics are labeled with `connection="host:port"` for filtering
- Dashboard displays data for the currently selected connection

## Environment Variables

### Database Connection

| Variable      | Required | Default     | Description                                 |
| ------------- | -------- | ----------- | ------------------------------------------- |
| `DB_HOST`     | Yes      | `localhost` | Valkey/Redis host to monitor                |
| `DB_PORT`     | No       | `6379`      | Valkey/Redis port                           |
| `DB_USERNAME` | No       | `default`   | Valkey/Redis ACL username                   |
| `DB_PASSWORD` | No       | -           | Valkey/Redis password                       |
| `DB_TYPE`     | No       | `auto`      | Database type: `auto`, `valkey`, or `redis` |
| `DB_NODE_USERNAME` | No  | -           | The username the nodes BetterDB reaches from `DB_HOST` (a Sentinel's primaries and replicas, or a cluster's other nodes) log in with. An empty value means no username (the `default` user). Unset, with `DB_NODE_PASSWORD` set, falls back to `DB_USERNAME`; with both unset the nodes have no credentials of their own |
| `DB_NODE_PASSWORD` | No  | -           | The password of those nodes. Never taken from `DB_PASSWORD` for node fan-out (see below) |
| `DB_MEMORY_LIMIT_BYTES` | No | -        | The memory limit of the `DB_HOST` node in bytes, at least 1 MiB (`1048576`), such as its container limit (`805306368` for 768 MiB). See [Memory limit of a connection](#memory-limit-of-a-connection) |

BetterDB does not need an admin user. See [Minimum ACL](minimum-acl) for a read-only monitoring user and the features each command enables.

If `DB_HOST` cannot be reached when BetterDB first starts with it, the connection is stored anyway and the health checks keep reconnecting it, every 10 seconds, like any other connection, so a database that starts after BetterDB is picked up without a restart. Refused credentials, and certificate authentication without TLS, are not stored; fix them and restart. Other errors, such as a TLS file that cannot be read, are stored and retried like an unreachable host. `DB_HOST` creates the connection only when no connection is stored yet. After that, while `DB_HOST` is set, each start updates that connection from the `DB_*` variables, and it cannot be removed; unset `DB_HOST` to remove it, for example after a mistyped host.

`DB_NODE_USERNAME` and `DB_NODE_PASSWORD` work like **Data node credentials** in the connection form: the connections BetterDB adds for the nodes it finds from `DB_HOST`, a Sentinel's primaries and replicas or a cluster's other nodes, log in with them, and so does node fan-out for a Sentinel. Per-node reads that a cluster connection makes itself still use `DB_USERNAME` and `DB_PASSWORD`. When only `DB_NODE_PASSWORD` is set, the username is taken from `DB_USERNAME`. The password is never taken from `DB_PASSWORD` for node fan-out, so the Sentinel's own password is not sent to the addresses it reports; auto-registered nodes still fall back to it, as with the form. Leave both unset for a cluster whose nodes take the same credentials as `DB_HOST`.

### Storage Backend

| Variable                  | Required    | Default           | Description                                                                                                                                                                                                       |
| ------------------------- | ----------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STORAGE_TYPE`            | No          | `memory`          | Storage backend: `memory`, `postgres`, `sqlite`, or `turso`                                                                                                                                                       |
| `STORAGE_URL`             | Conditional | -                 | PostgreSQL connection URL (required if `STORAGE_TYPE=postgres`), or libSQL URL (required if `STORAGE_TYPE=turso`)                                                                                                 |
| `STORAGE_AUTH_TOKEN`      | Conditional | -                 | Turso auth token (startup requires it when `STORAGE_URL` uses `libsql://`, and rejects it when `STORAGE_URL` uses `http://`; a hosted `https://` endpoint needs it too but is not checked at startup - see below) |
| `STORAGE_SQLITE_FILEPATH` | No          | `./data/audit.db` | SQLite database file path (only for `STORAGE_TYPE=sqlite`)                                                                                                                                                        |

**Warning**: `memory` is for development and testing only. Users and sessions live in the process, so a restart loses them, the instance returns to the register screen, and the next visitor claims the owner account. With [`AUTH_BOOTSTRAP_*`](user-control#creating-the-owner-at-startup) set, the owner is created again at every start instead. Use `postgres` (or `sqlite`, outside the default Docker image) for anything other people can reach.

**Note**: `sqlite` writes to a local file through the `better-sqlite3` native module, which is stripped from the `latest` (no-AI) Docker image - use it for local development, or pick `postgres`, `turso`, or `memory` for Docker deployments.

**Note**: `turso` reuses the SQLite adapter over the libSQL wire protocol, so it needs no native module and works in every Docker image. It is opt-in: set `STORAGE_TYPE=turso` plus `STORAGE_URL` (and `STORAGE_AUTH_TOKEN` for `libsql://` URLs), exactly like the `postgres` backend.

**Note**: `http://` is for an unauthenticated local `sqld` only. An auth token on an `http://` URL is rejected at startup, because libSQL sends it as given and the token would cross the network in cleartext.

**Note**: only `libsql://` makes the auth token a startup requirement. `https://` and `http://` are also accepted so a self-hosted or local `sqld` can run without one, which means a hosted `https://` Turso URL with a missing or empty `STORAGE_AUTH_TOKEN` starts cleanly and fails on the first query instead. If a `turso` deployment starts and then reports auth errors on every read, check the token before anything else.

### Application Settings

| Variable   | Required | Default      | Description                                      |
| ---------- | -------- | ------------ | ------------------------------------------------ |
| `PORT`     | No       | `3001`       | Application HTTP port                            |
| `NODE_ENV` | No       | `production` | Node environment (`production` or `development`) |

### Security

| Variable                  | Required | Default                | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------- | -------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ENCRYPTION_KEY`          | No       | -                      | Master key for encrypting stored connection passwords **and SSH tunnel secrets** (min 16 characters)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `ENCRYPTION_KEK_SALT`     | No       | `betterdb-kek-salt-v1` | Salt used for key derivation (customize for additional security)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `WORKSPACE_DISABLED`      | No       | `false`                | Run without user control: no login, no roles, no Team page. Existing installs upgrading with the default see a register screen on first load                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `AUTH_SECRET`             | No       | generated              | Session signing secret, at least 32 characters. Generated once and stored in `BETTERDB_DATA_DIR/auth-secret` when unset; set it explicitly when running more than one replica. When the data directory is read-only the API keeps booting with an in-memory secret and logs a warning: sessions are then invalidated on every restart                                                                                                                                                                                                                                                                                                                                                                                                            |
| `AUTH_PUBLIC_URL`         | No       | inferred               | Public origin used for session cookies and CSRF origin checks, e.g. `https://monitor.example.com`. When unset, the origin check accepts the host the request carries under either scheme; setting it pins the check to this origin. Browser CLI and monitor tail WebSocket upgrades that carry an `Origin` header are accepted only from this origin, from the host the request carries, or, outside production (`NODE_ENV` other than `production`), from the Vite dev server at `http://localhost:5173`, and answer `403` otherwise. Session cookies are marked `Secure` only when this starts with `https://`, so installs served over HTTPS (including behind a TLS-terminating proxy) should set it and keep session cookies off plain HTTP |
| `AUTH_BOOTSTRAP_EMAIL` / `AUTH_BOOTSTRAP_EMAIL_FILE` | No | - | Email of the workspace owner to create at startup when there are no users yet. `_FILE` reads it from a file, such as a mounted secret, minus one trailing line ending. Set one form, not both. Requires a password too. Does nothing once any user exists. See [Creating the owner at startup](user-control#creating-the-owner-at-startup) |
| `AUTH_BOOTSTRAP_PASSWORD` / `AUTH_BOOTSTRAP_PASSWORD_FILE` | No | - | That owner's initial password, 8 to 128 characters. Prefer `_FILE`, so it is not in the process environment. Changing it later does not change the owner's password, except with `STORAGE_TYPE=memory`, where the owner is created again at every start |
| `AUTH_BOOTSTRAP_NAME` | No | email before `@` | Display name of that owner |
| `TRUST_PROXY`             | No       | `false`                | Trust `X-Forwarded-For`, `X-Forwarded-Host` and `X-Forwarded-Proto`. Set to a comma-separated list of proxy addresses/CIDRs (`10.0.0.0/8,127.0.0.1`) so client IPs, rate limits and the CSRF origin check see the browser-facing host, or to `true` when the API is only reachable through the proxy. A hop count (`1`) is refused with a warning: Fastify's hop-count matching ignores the connecting address, so anyone who reaches the API directly can spoof the headers. Leave unset when the API is reachable directly                                                                                                                                                                                                                     |
| `AUTH_BROKER_URL`         | No       | `https://betterdb.com` | Origin of the BetterDB sign-in page for Google and GitHub. In production (`NODE_ENV=production`) broker sign-in only turns on once `AUTH_PUBLIC_URL` is also set, because the callback origin must not come from the request's `Host` header                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `AUTH_BROKER_DISABLED`    | No       | `false`                | Turn off Google and GitHub sign-in, e.g. for air-gapped installs. The buttons are hidden and the broker sign-in routes answer `404`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `AUTH_BROKER_PUBLIC_KEY`  | No       | embedded key           | PEM public key that verifies Google and GitHub sign-ins. Replaces the embedded key. The embedded key ships with the release that turns the feature on; until then, Google and GitHub sign-in stays off unless this is set. Write line breaks as `\n` to keep the key on one line                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `AUTH_BROKER_KEY_ID`      | No       | `brk-override`         | Key id for the `AUTH_BROKER_PUBLIC_KEY` override                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `ACTIVITY_RETENTION_DAYS` | No       | `90`                   | Days to keep activity log rows (API mutations, browser CLI commands, sign-ins and sign-outs). Older rows are deleted once a day and at startup                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `PLACEMENT_ACTION_RETENTION_DAYS` | No | `90` | Days to keep finished slot moves and their steps. Older ones are deleted once a day and at startup, also when sign-in is off. Moves still in progress are kept, and so are moves inside the longest slot cooldown or no-return window of any cluster's policy |

**Roles**: The first account to register, or the one created from `AUTH_BOOTSTRAP_*`, becomes the workspace owner, who holds the `admin` role. Admins can change anything. Members can see the team's names and roles but not email addresses. Members are read-only: every `POST`, `PUT`, `PATCH`, and `DELETE` request answers `403` except signing in/out and a small set of read-only `POST` endpoints (vector-search similarity search, profiling, and full-text search, plus the monitor session preflight check, which run a query but do not mutate data). Two reads are admin-only as well: `GET /metrics/config` and `GET /metrics/config/:parameter` answer `403` for members because the server configuration they return can carry credentials (for example `requirepass` or `masterauth`). The browser CLI and the monitor tail both require a signed-in session — an unauthenticated socket is rejected before the WebSocket handshake completes — and a member's CLI session is restricted to read-only commands regardless of `BETTERDB_UNSAFE_CLI`; `CONFIG`, `ACL`, `DEBUG`, and `CLIENT` are refused for members outright because they expose server configuration and credentials, and `SLOWLOG RESET`, `COMMANDLOG RESET`, and `LATENCY RESET` are refused because they clear diagnostic state. Members can read monitor capture sessions, including the live tail; captured values are redacted only when `MONITOR_REDACT_VALUES=true`.

**Sign in with Google or GitHub**: Self-hosted installs can offer Google and GitHub sign-in buttons on the login, register and accept-invite screens, handled by a sign-in page at `AUTH_BROKER_URL`. The install needs outbound browser access to that origin; nothing else leaves your network. Signing in with Google or GitHub only works for an email that already belongs to a member, has a pending invitation, or arrives while the workspace is empty (in which case that person becomes the owner) — linking a Google or GitHub account to a monitor account is always by matching email. In production, this requires `AUTH_PUBLIC_URL` to be set: without it, `GET /system/workspace` reports the buttons as unavailable and the sign-in routes answer `404`, because the callback address sent to the broker must come from a configured origin, not from whatever `Host` header the request happened to carry. The key that verifies these sign-ins ships with the release that turns the feature on. Until then, Google and GitHub sign-in stays off unless you set `AUTH_BROKER_PUBLIC_KEY`. `AUTH_BROKER_DISABLED=true` hides the buttons and makes the sign-in routes answer `404`.

**Invitations**: Admins add people from the Team page. Creating an invitation returns a one-time link (`<AUTH_PUBLIC_URL>/invite/<token>`, or the requesting origin when `AUTH_PUBLIC_URL` is unset) that the admin copies and sends by any channel; the monitor sends no email. The link is shown once, expires after 7 days, and is stored only as a hash. Opening it shows the invited email and role; the invitee sets a name and password and is signed in as a `member` or `admin` according to the invitation. Admins can revoke pending invitations; re-inviting an email whose earlier invitation was revoked, accepted or expired issues a fresh link. The owner can change any other member's role, remove members (which ends their sessions), and transfer ownership to an admin (a member must first be promoted to admin); the previous owner then remains an admin. Public registration stays closed after the first account.

**Activity log**: Every `POST`, `PUT`, `PATCH`, and `DELETE` request made by a signed-in user is recorded with the user, the source IP, the connection (`X-Connection-Id`), the route, the response status and, where the route has one, the affected object (a connection id, an invitation id, a member id, a bulk-delete job id, the hot shard of a slot rebalance). Sign-ins, sign-outs and invitation acceptances are recorded as `auth.login` / `auth.logout`, and every browser CLI command as `cli.command` with the command name and argument count (argument values are kept only for read commands, never for `AUTH`, `HELLO`,
`CONFIG`, `ACL` or `MIGRATE`, and at most the first 16 arguments of 128 characters each). Requests refused before they reach the route, with `401` (not signed in) or `403` (a member's change, or a role the route needs), are not recorded. A refusal the route answers itself, such as a blocked slot rebalance (`403`), is recorded with its status. Admins read the log from the Activity tab of the Team page or from `GET /api/workspace/activity` (`actor`, `action`, `from`, `to`, `cursor`, `limit` ≤ 100), and rows are kept for `ACTIVITY_RETENTION_DAYS`.

**Password Encryption**: When `ENCRYPTION_KEY` is set, all connection passwords are encrypted at rest using envelope encryption (AES-256-GCM). Each password gets a unique encryption key (DEK) that is itself encrypted with a master key (KEK) derived from your `ENCRYPTION_KEY`. The same encryption covers SSH tunnel secrets (SSH password, key passphrase, and inline private keys).

- If not set, passwords are stored in plaintext (a warning is logged at startup)
- Use a strong, random key (e.g., `openssl rand -base64 32`)
- Store the key securely (e.g., in a secrets manager)
- If you lose the key, encrypted passwords cannot be recovered
- Optionally set `ENCRYPTION_KEK_SALT` to a custom value for defense-in-depth (attackers would need both key and salt)

### SSH Tunnels

A connection can reach its database through an SSH bastion/jump host (single hop) instead of connecting directly. Configure it per-connection via the web UI ("Connect via SSH tunnel") or the connection API (`sshTunnel` field). Authentication is a password or a private key.

| Variable               | Required | Default | Description                                                                                                                                                                                              |
| ---------------------- | -------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BETTERDB_SSH_KEY_DIR` | No       | -       | Directory that server-side SSH private keys must live in. Enables the "server file path" key source; a connection's `privateKeyPath` must resolve inside this directory. Unset disables file-based keys. |
| `BETTERDB_TLS_CERT_DIR` | No       | -       | Directory that server-side TLS files (CA bundle, client certificate, private key) must live in. Enables the "server file paths" source for a connection's `tlsConfig`; its `caPath`/`certPath`/`keyPath` must resolve inside this directory. Unset disables file paths (inline PEM still works). |
| `DB_TLS_CA_FILE` | No       | -       | PEM CA bundle used to verify the env-configured database's server certificate (private PKI). |
| `DB_TLS_CERT_FILE` / `DB_TLS_KEY_FILE` | No | - | PEM client certificate and private key presented to the env-configured database (mutual TLS). |
| `DB_TLS_KEY_PASSPHRASE` | No       | -       | Passphrase for `DB_TLS_KEY_FILE`. |
| `DB_AUTH_MODE` | No       | `password` | `certificate` sends no `AUTH`; the server maps the client certificate to an ACL user (`tls-auth-clients-user`). Requires `DB_TLS=true` and a client certificate + key. |

**Private key sources**:

- **Inline (paste key)** — the PEM key content is submitted with the connection. It is encrypted at rest **only when `ENCRYPTION_KEY` is set**; without it, the key (like connection passwords) is stored in plaintext and a warning is logged at startup. Works in any deployment, including managed/cloud.
- **Server file path** — the key already exists on the monitor server's filesystem. Set `BETTERDB_SSH_KEY_DIR` to the directory holding allowed keys; the connection's `privateKeyPath` is resolved relative to it and rejected if it escapes the directory (no path traversal). Best for self-hosted deployments that mount keys as a secret volume.

**Host key verification**: pin the SSH server's SHA256 host-key fingerprint on the connection (`hostKeyFingerprint`, e.g. `SHA256:...` from `ssh-keyscan -t ed25519 HOST | ssh-keygen -lf -`). When set, the tunnel is refused unless the server presents a matching key, which prevents a man-in-the-middle on the bastion path. When left unset the server key is accepted and a warning is logged.

The Valkey/Redis client connects to `127.0.0.1:<local-forwarded-port>` through the tunnel. When TLS is enabled, the certificate is still validated against the real database hostname (SNI `servername`), not localhost.

**Host key verification (TOFU):** if you leave `hostKeyFingerprint` unset, the SSH server's key is trusted on first connect and then pinned automatically — subsequent connects are refused if the key changes. Pin the fingerprint up front (see above) to avoid trusting the first key blind.

**Password auth:** password and keyboard-interactive (PAM) bastions are both supported; a password is answered to interactive prompts automatically.

**Known limitation — cluster/Sentinel:** only the configured connection is tunnelled. Cluster/Sentinel monitoring connects to peer nodes at the addresses they advertise, directly rather than through the tunnel, so nodes reachable only via the bastion (e.g. ElastiCache/MemoryDB in a private subnet) will not have per-node views. Use tunnels for single-node/primary monitoring.

### Audit Trail

| Variable                 | Required | Default | Description                               |
| ------------------------ | -------- | ------- | ----------------------------------------- |
| `AUDIT_POLL_INTERVAL_MS` | No       | `60000` | ACL audit polling interval (milliseconds) |

### Anomaly Detection

| Variable                                 | Required | Default   | Description                                                                                                                            |
| ---------------------------------------- | -------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `ANOMALY_DETECTION_ENABLED`              | No       | `true`    | Enable anomaly detection features (Pro tier required)                                                                                 |
| `ANOMALY_POLL_INTERVAL_MS`               | No       | `1000`    | Anomaly detection polling interval (milliseconds)                                                                                     |
| `ANOMALY_FLEET_WINDOW_MS`                | No       | `10000`   | How long spike findings in a cluster are held to see if most nodes moved together (milliseconds; `0` turns this off)                  |
| `ANOMALY_FLEET_MIN_FRACTION`             | No       | `0.5`     | Share of the cluster's polling nodes that must spike together for one cluster-wide finding                                            |
| `ANOMALY_FLEET_MIN_NODES`                | No       | `3`       | Fewest nodes that must spike together for one cluster-wide finding                                                                    |
| `ANOMALY_FLEET_HOLD_MS`                  | No       | `300000`  | After a cluster-wide finding, how long repeats of the same spike are folded into it (milliseconds)                                    |
| `ANOMALY_OUTAGE_GROUP_WINDOW_MS`         | No       | `10000`   | How long cluster state and Raft quorum loss reports from one cluster are held to group them into one alert (milliseconds; `0` turns this off) |
| `ANOMALY_OUTAGE_GROUP_MIN_NODES`         | No       | `2`       | Fewest nodes of one cluster that must report the same outage for one grouped alert |
| `ANOMALY_OUTAGE_GROUP_MAX_HOLD_MS`       | No       | `86400000` | How long later reports of the same outage keep joining a grouped alert (milliseconds; `0` stops later reports from joining an existing alert) |
| `ANOMALY_CACHE_TTL_MS`                   | No       | `3600000` | Anomaly detection cache TTL (milliseconds)                                                                                            |
| `ANOMALY_PROMETHEUS_INTERVAL_MS`         | No       | `30000`   | Prometheus summary update interval (milliseconds)                                                                                     |
| `ANOMALY_SLOWLOG_IGNORE_OWN_CLIENTS`     | No       | `true`    | Leave BetterDB's own clients (`BetterDB-Monitor`, `BetterDB-Agent`, `BetterDB-CLI`, and `-` suffixes) out of slowlog anomaly counts and the `slowlog.threshold` webhook. `BetterDB-Migration-*` still counts |
| `ANOMALY_SLOWLOG_IGNORE_CLIENT_PREFIXES` | No       | empty     | Comma-separated client-name prefixes also left out of slowlog anomaly counts and the `slowlog.threshold` webhook, for example `valkey-operator`                            |
| `ANOMALY_SLOWLOG_IGNORE_COMMANDS`        | No       | empty     | Comma-separated slowlog commands to leave out of anomaly counts and the `slowlog.threshold` webhook, lower-case `cmd` or `cmd\|subcmd`, for example `cluster\|slot-stats,latency\|histogram` |
| `LATENCY_REGRESSION_IGNORE_COMMANDS` | No | admin and monitoring commands | Comma-separated commands the P99 latency-regression guard never reports, as lower-case latencystats names (`cmd` or `cmd\|subcmd`); `cmd\|*` matches every subcommand. Replaces the built-in list: `info`, `ping`, `select`, `hello`, `auth`, `role`, `dbsize`, `lastsave`, `time`, `client\|*`, `config\|get`, `slowlog\|*`, `commandlog\|*`, `latency\|*`, `memory\|stats`, `memory\|doctor`, `acl\|whoami`, `acl\|log`, `command\|*`, `module\|list`, `cluster\|info`, `cluster\|nodes`, `cluster\|shards`, `cluster\|slots`, `cluster\|slot-stats`, `cluster\|myid`, `cluster\|getslotmigrations`, `cluster\|links`, `readonly`, `readwrite`. Set it empty (`LATENCY_REGRESSION_IGNORE_COMMANDS=`) to report every command. `cluster\|slots` and `cluster\|shards` bursts are still used to spot topology-refresh spikes |
| `LATENCY_REGRESSION_EXTRA_IGNORE_COMMANDS` | No | empty | Comma-separated commands added to the list above, in the same form |
| `ANOMALY_TOPOLOGY_DIVERGENCE_ENABLED` | No | `true` | Compare the cluster views of several nodes of a gossip cluster ([topology_divergence](anomaly-detection.md#topology_divergence), [partial_membership](anomaly-detection.md#partial_membership)). `false`, `0`, `no` or `off` switches it off |
| `ANOMALY_TOPOLOGY_DIVERGENCE_NODES_PER_ZONE` | No | `1` | Nodes asked for their view per availability zone |
| `ANOMALY_TOPOLOGY_DIVERGENCE_RANDOM_NODES` | No | `3` | Nodes asked among those without a zone, and the smallest sample |
| `ANOMALY_TOPOLOGY_DIVERGENCE_MIN_POLLS` | No | `3` | Rounds in a row a disagreement must hold before it is raised, and rounds of agreement before it is closed |
| `ANOMALY_TOPOLOGY_DIVERGENCE_INTERVAL_MS` | No | `5000` | Time between rounds (milliseconds), never shorter than the poll interval. A round runs on the poll nearest to it |
| `POD_MEMORY_LIMIT_LOOKUP` | No | `true` | Read the memory limit of the pod a monitored node runs in from the Kubernetes API, as BetterDB's own ServiceAccount. Only when BetterDB runs in a pod that may `list` pods, and endpoint slices for a node named by its Service, which the [Helm chart](install/kubernetes.md#memory-limits-of-the-monitored-pods) grants; elsewhere nothing is read. `false`, `0`, `no` or `off` switches it off |
| `POD_MEMORY_LIMIT_NAMESPACES` | No | BetterDB's own namespace | Namespaces to look for the pods in, comma-separated, or `*` for every namespace. Name the namespace Valkey runs in when it is not BetterDB's own. The Helm chart sets it from `podMemoryLimits` |
| `BETTERDB_SLOT_MIGRATION` | No | `false` | Let admins run a suggested slot rebalance on Valkey 9.0+ clusters from the Anomalies page ([Running a plan](anomaly-detection.md#running-a-plan)), and approve cancelling a stuck slot migration on the [Actions page](actions.md). A warning is logged at startup when it is `true` |
| `BETTERDB_PLACEMENT_AUTO` | No | `false` | Let admins turn on the Auto [placement mode](anomaly-detection.md#placement-modes) for a cluster on an Enterprise licence. While it is not `true`, Auto is blocked with `auto_flag_off` |
| `BETTERDB_CONFIG_ACTIONS` | No | `false` | Let admins approve config changes on the [Actions page](actions.md). Without it the **Apply a recommended config change** kind stops at Recommend. It also needs durable storage and sign-in |
| `BETTERDB_TOPOLOGY_ACTIONS` | No | `false` | Let admins approve changes to cluster membership on the [Actions page](actions.md), such as **Forget a ghost node**, **Clear stale slot flags on a replica** and **Demote an empty primary**. Without it those kinds stop at Recommend. It also needs durable storage and sign-in |
| `BETTERDB_PERSISTENCE_ACTIONS` | No | `false` | Let admins approve **Retry a failed snapshot** on the [Actions page](actions.md#retry-a-failed-snapshot), which sends `BGSAVE` to a primary that refuses writes because its last snapshot failed. Without it the kind stops at Recommend. It also needs durable storage and sign-in |
| `BETTERDB_ACTIONS_AUTO` | No | `false` | Let an admin signed in to the web app turn on Auto for a kind of action on the [Actions page](actions.md) whose ceiling allows it (config changes, cancelling a stuck slot migration, forgetting a ghost node, clearing stale slot flags on a replica, demoting an empty primary, retrying a failed snapshot). It also needs an Enterprise licence; without one, turning it on answers `402`. Auto holds only while the connection points at the host and port it was turned on for: pointed elsewhere, the kind runs as Approve with `host_changed`, and actions Auto approved but not yet started expire. Without the flag these kinds stop at Approve; slot moves keep their own Auto, under `BETTERDB_PLACEMENT_AUTO` |

### Monitor Health Gate

These thresholds decide when anomaly-triggered and scheduled MONITOR captures are skipped. See [Monitor](monitor.md) for how each signal is read.

| Variable                            | Required | Default    | Description                                                                                                                                            |
| ----------------------------------- | -------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `MONITOR_MEMORY_PCT_THRESHOLD`      | No       | `85`       | Skip when `used_memory` reaches this percentage of `maxmemory`                                                                                         |
| `MONITOR_RECENT_OOM_WINDOW_MS`      | No       | `300000`   | Skip when an OOM-correlated anomaly occurred within this window (milliseconds)                                                                         |
| `MONITOR_RECENT_FAILOVER_WINDOW_MS` | No       | `120000`   | Skip when a replication role change occurred within this window (milliseconds)                                                                         |
| `MONITOR_REPLICATION_LAG_BYTES`     | No       | `10485760` | Skip when the furthest-behind replica's acked offset is at least this many bytes from the primary offset                                               |
| `MONITOR_REPLICA_IO_STALE_SEC`      | No       | `30`       | Skip when `master_last_io_seconds_ago` on a replica, or a replica's `lag` on a primary, is greater than this; keep it above `repl-ping-replica-period` |

### Monitor Capture Limits

| Variable                               | Required | Default                                                    | Description                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------- | -------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MONITOR_CAPTURE_RECONCILE_ON_STARTUP` | No       | `true` on `sqlite`/`memory`, `false` on `postgres`/`turso` | On startup, mark every capture session still `running` that this process does not own as `failed` (`api_restart`). Off by default on storage several API instances can share, because one instance cannot tell a peer's live capture from an orphan; the periodic sweep still fails rows older than the maximum capture duration plus two minutes. Set `true` only when a single API instance uses the database. |
| `MONITOR_MAX_BYTE_CAP`                 | No       | `524288000`                                                | Largest `byteCap` a capture request may ask for (500 MB). Larger values are rejected with `400`.                                                                                                                                                                                                                                                                                                                 |
| `MONITOR_MAX_LINE_CAP`                 | No       | `50000000`                                                 | Largest `lineCap` a capture request may ask for. Larger values are rejected with `400`.                                                                                                                                                                                                                                                                                                                          |

### Prometheus Metrics

| Variable                      | Required | Default           | Description                                                                                                                                                                           |
| ----------------------------- | -------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PROMETHEUS_POLL_INTERVAL_MS` | No       | `5000`            | How often exported metrics are refreshed (milliseconds)                                                                                                                               |
| `PROMETHEUS_STALENESS_MS`     | No       | 3 × poll interval | Drop a connection's gauge series after this long without a successful `INFO` read (ms, ≥ 1000, raised to 3 × poll interval if lower)                                                  |
| `METRICS_EXPORT_PROFILE`      | No       | `full`            | `vitals` exports a fixed set of series per connection (no per-db, per-slot or pattern-labelled series); `full` exports everything. Applies to the scrape endpoint and the OTLP mirror |
| `METRICS_SLOT_STATS_TOP_N`    | No       | `100`             | Export slot stats for the top N slots by key count (0–16384, `0` disables). Ignored under `vitals`                                                                                    |
| `METRICS_KEY_PATTERNS_TOP_N`  | No       | `100`             | Export key-size gauges for the top N key patterns by total memory from the latest key analytics run (Pro; 0–10000, `0` disables). Ignored under `vitals`                              |
| `METRICS_KEY_DETAILS_TOP_N`   | No       | `10`              | Export per-key size gauges for the top N largest keys (Pro; 0–50, `0` disables only the per-key family — key names become label values). Ignored under `vitals`                       |
| `PROMETHEUS_METRICS_ENABLED`  | No       | `true`            | Set to `false` to disable `/api/prometheus/metrics` entirely (the OTLP mirror keeps exporting)                                                                                        |
| `PROMETHEUS_METRICS_TOKEN`    | No       | _(none)_          | Bearer token required to scrape the metrics endpoint; required when `CLOUD_MODE` is set and the endpoint is enabled                                                                   |
| `PROMETHEUS_METRICS_PUBLIC_TOKEN` | No   | _(none)_          | Optional second accepted scrape token, meant to be published (e.g. a live demo). Configuring either token switches the endpoint to bearer-required; rotating this one never affects scrapes using the primary |

### Client Analytics

| Variable                                   | Required | Default    | Description                                                                                                                                  |
| ------------------------------------------ | -------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `CLIENT_ANALYTICS_POLL_INTERVAL_MS`        | No       | `60000`    | Client analytics polling interval (milliseconds)                                                                                             |
| `CLIENT_ANALYTICS_WINDOW_MS`               | No       | `86400000` | Window for unique name/user/IP counts, average age and per-name/per-user figures, in the Prometheus gauges and the default stats response (24 hours) |
| `CLIENT_ANALYTICS_ROLLUP_RETENTION_DAYS`   | No       | `90`       | Days of 5-minute rollup rows to keep (pruned hourly; the general retention window also applies, shorter wins). Also the furthest back the backfill reaches and the span of the headline peak       |
| `CLIENT_ANALYTICS_RAW_RETENTION_DAYS`      | No       | -          | Days of raw client snapshots to keep, pruned hourly in chunks; unset = keep forever                                                         |
| `CLIENT_ANALYTICS_QUERY_BUDGET_MS`         | No       | `2000`     | Client analytics and audit stats storage calls slower than this log one warning per method, then stay quiet for that method for 5 minutes  |

A background aggregator folds new client snapshots into 5-minute rollups and refreshes the in-memory stats every 15 seconds. Catching up after downtime and backfilling older history both read raw snapshots in 1-hour chunks, at most 4 per connection per run. The cadence and chunking are fixed.

Stats merged across connections (`GET /client-analytics/stats` without a connection) sum each connection's newest snapshot batch for the current counts. A connection counts toward current if its newest batch is within max(one bucket, two poll intervals) of the newest batch overall, that is max(5 minutes, 2 × the client analytics poll interval, `CLIENT_ANALYTICS_POLL_INTERVAL_MS` or the `clientAnalyticsPollIntervalMs` setting), so a single missed poll never drops a connection; one further behind still counts toward peaks, unique counts and average ages.

### Cluster Auto-Registration

| Variable                      | Required | Default | Description                                                                                                                     |
| ------------------------------ | -------- | ------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `CLUSTER_AUTO_REGISTER_NODES` | No       | `false` | Default for whether a cluster connection auto-registers its nodes as child connections; overridable per connection. Set to `true` for cluster mode enabled AWS ElastiCache caches: without it the Dashboard and per-node views describe only the node behind the Configuration endpoint. See [Cluster Auto-Registration](cluster-auto-registration.md) |
| `CLUSTER_NODE_COMMAND_TIMEOUT_MS` | No | `5000` | How long BetterDB waits for one command sent directly to a cluster node, in milliseconds (100 to 2147483647). It applies to the client BetterDB keeps open to each node, which is shared by per-node checks, replica reads, slowlog and commandlog reads, CVE probes and cluster-wide bulk delete. When a command or a connect runs out of time, BetterDB closes its client to that node, so other reads on that client fail too, skips the node for 30 seconds and then tries it again in the background. A node that accepts connections but stops answering therefore does not hold up the poll. A command that timed out may still have run on the node |
| `SENTINEL_AUTO_REGISTER_NODES` | No       | `false` | Default for whether a Sentinel connection auto-registers the primaries and replicas it monitors; overridable per connection. See [Sentinel Auto-Registration](sentinel-auto-registration.md) |

### Data Retention

| Variable               | Required | Default | Description                                                                                                                                        |
| ---------------------- | -------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LOCAL_RETENTION_DAYS` | No       | -       | Self-hosted only: days of monitoring history to keep (daily sweep). Seeds the setting when the settings row is first created; unset = keep forever |

Self-hosted BetterDB keeps stored monitoring history **indefinitely by default**, bounded only by your storage backend's capacity and disk space. The retention window, once set, covers every store: slow log and command log entries, client/latency/memory snapshots, latency histograms, anomaly events and correlated groups, **ACL audit entries**, key pattern snapshots and hot keys, webhook deliveries, monitor captures (sessions, chunks, triggers, scheduled), AI cache samples, OTel spans, command/latency stats samples, and vector index snapshots.

To keep the database from growing forever, set a retention window from **Settings → Data Retention** in the UI. On a fresh install the window can also be seeded with `LOCAL_RETENTION_DAYS` — the env var applies only when the settings row is first created; after that the settings page owns the value, so clearing it there sticks even if the env var stays set. A daily sweep then deletes history older than the window, and the high-volume sample stores (command/latency stats samples, vector index snapshots, AI cache samples, OTel spans) are additionally trimmed to the same window on an hourly cycle. Nothing is deleted while the window is unset.

Client analytics keeps two stores. Raw client snapshots (`client_snapshots`) follow the retention window above like every other store, and can additionally be capped with `CLIENT_ANALYTICS_RAW_RETENTION_DAYS` (unset by default, so raw snapshots are kept until the retention window removes them). The 5-minute rollups (`client_analytics_rollups`, 288 rows per connection per day) are also swept by the retention window like every other store, and are additionally pruned hourly after `CLIENT_ANALYTICS_ROLLUP_RETENTION_DAYS` (default 90); whichever is shorter wins. The sweep also removes rollups left behind by removed connections. Capping raw snapshots with `CLIENT_ANALYTICS_RAW_RETENTION_DAYS` therefore does not remove the long-range history served from rollups.

**BetterDB Cloud** applies the tier-based retention policy (Community 7 days, Pro 90, Enterprise 365) automatically; the local retention setting has no effect there.

### Webhooks

| Variable       | Required | Default | Description                                                                                                                                                                    |
| -------------- | -------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `FRONTEND_URL` | No       | -       | Public base URL of the web UI (e.g. `https://monitor.example.com`). Used to build "View in BetterDB" links in Slack/Discord messages and the `incidentUrl` field of `anomaly.detected` and `anomaly.sequence.detected`; unset = messages render without the link and the field is left out |
| `WEBHOOK_ALLOWED_PRIVATE_CIDRS` | No | _(empty)_ | Comma-separated IPv4/IPv6 CIDRs that webhooks may deliver to even though they are private, e.g. `10.244.0.0/16,10.96.0.0/12`. Empty = public receivers only. An invalid entry, or one that overlaps a cloud metadata or link-local range, fails startup. Ignored in cloud mode. See [Receivers on a Private Network](webhooks.md#receivers-on-a-private-network) |
| `WEBHOOK_ALLOWED_PRIVATE_HOSTS` | No | _(empty)_ | Comma-separated hostnames, exact (`relay.internal`) or suffix wildcards (`*.svc.cluster.local`), that may resolve to a private address. Never unblocks loopback or metadata addresses. An invalid entry fails startup. Ignored in cloud mode |

### License Configuration

Pro/Enterprise features are unlocked with a license, and there are **two ways** to
provide one. Pick based on whether the monitor can reach the internet:

#### Option 1 — Online license key (default)

For monitors that can reach `betterdb.com`. Set your key; the monitor validates it
online and caches a **locally-verified signed token**, so your tier keeps working
through short outages (up to 7 days) and restarts.

```bash
-e BETTERDB_LICENSE_KEY=btdb_xxxxxxxxxxxxxxxx
```

#### Option 2 — Offline / air-gapped license token

For monitors with **no internet access**. Download a signed offline license token
from [betterdb.com/account/licenses](https://www.betterdb.com/account/licenses)
(Pro/Enterprise), and provide it as a mounted file or an inline string. The monitor
verifies it locally against embedded public keys and **never phones home** —
telemetry and update checks are automatically disabled.

```bash
# as a mounted file (recommended — pairs with a Docker/K8s secret mount)
-e BETTERDB_OFFLINE_LICENSE_FILE=/run/secrets/betterdb-license.jwt
# …or inline as a JWT string
-e BETTERDB_OFFLINE_LICENSE=eyJhbGciOiJSUzI1NiIs...
```

You can also paste/upload it at runtime: **Settings → License → “Air-gapped
environment? Activate an offline license.”** See
**[Offline & Air-Gapped Licenses](./offline-licenses.md)** for the full flow
and verification precedence.

| Variable                        | Required | Default                                        | Description                                                                                                                          |
| ------------------------------- | -------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `BETTERDB_LICENSE_KEY`          | No       | -                                              | Online license key (Option 1); validated against `ENTITLEMENT_URL`.                                                                  |
| `BETTERDB_OFFLINE_LICENSE`      | No       | -                                              | Offline license token as a JWT string (Option 2).                                                                                    |
| `BETTERDB_OFFLINE_LICENSE_FILE` | No       | -                                              | Path to an offline license `.jwt` (Option 2); falls back to `<data-dir>/license-offline.jwt`.                                        |
| `BETTERDB_DATA_DIR`             | No       | `/app/data` (Docker) / `./data` (local)        | Directory for persisted state: license files (`license.key`, `license.jwt`, `license-offline.jwt`, `license-clock.json`), `instance-id` and `auth-secret`, all written mode `0600`. |
| `BETTERDB_TELEMETRY`            | No       | `true`                                         | Enable anonymous telemetry (set `false` to disable; force-disabled in air-gapped mode).                                              |
| `ENTITLEMENT_URL`               | No       | `https://www.betterdb.com/api/v1/entitlements` | Entitlement validation endpoint (Option 1).                                                                                          |
| `LICENSE_CACHE_TTL_MS`          | No       | `3600000`                                      | License cache TTL (milliseconds)                                                                                                     |
| `LICENSE_MAX_STALE_MS`          | No       | `604800000`                                    | Maximum stale license age (milliseconds)                                                                                             |
| `LICENSE_TIMEOUT_MS`            | No       | `10000`                                        | License validation timeout (milliseconds)                                                                                            |

> **Persisting license state (Docker/Kubernetes):** the signed-token outage grace
> (Option 1) and UI/runtime-activated offline licenses (Option 2) are written to the
> data directory — `/app/data` in the image. If you don't mount a volume there, that
> state is re-fetched online, or lost for air-gapped hosts, on every restart/upgrade.
> **The container runs as UID 1001** — a freshly-created volume mounts root-owned, so
> the monitor logs `EACCES … open '/app/data/license.jwt'` and can't persist. Make the
> volume writable by UID 1001 once:
>
> ```bash
> docker volume create betterdb-data
> docker run --rm -v betterdb-data:/d alpine chown 1001:1001 /d   # one-time
> docker run -d -v betterdb-data:/app/data -e BETTERDB_OFFLINE_LICENSE_FILE=... betterdb/monitor
> ```

**Telemetry**: BetterDB Monitor collects anonymous usage telemetry to help improve the product. No personally identifiable information is collected. The telemetry includes:

- Instance ID (a hash of DB_HOST, DB_PORT, STORAGE_URL and HOSTNAME, or a random id when none is set, kept in the data directory)
- Application version
- Platform and architecture (e.g., linux, x64)
- Node.js version
- License tier (community/pro/enterprise)

To disable telemetry, set `BETTERDB_TELEMETRY=false` in your environment variables.

### Version Update Checks

| Variable                    | Required | Default   | Description                                            |
| --------------------------- | -------- | --------- | ------------------------------------------------------ |
| `VERSION_CHECK_INTERVAL_MS` | No       | `3600000` | Version check interval (milliseconds, default: 1 hour) |

BetterDB Monitor automatically checks for new versions and displays an update banner in the web UI when a newer version is available. Version information comes from the entitlement server's answer to the license check.

### Key Analytics (Pro Tier)

| Variable                        | Required | Default  | Description                                      |
| ------------------------------- | -------- | -------- | ------------------------------------------------ |
| `KEY_ANALYTICS_SAMPLE_SIZE`     | No       | `10000`  | Number of keys to sample for analytics           |
| `KEY_ANALYTICS_SCAN_BATCH_SIZE` | No       | `1000`   | Batch size for key scanning operations           |
| `KEY_ANALYTICS_INTERVAL_MS`     | No       | `300000` | Key analytics collection interval (milliseconds) |
| `KEY_ANALYTICS_WHOLE_CLUSTER`   | No       | `true`   | On a cluster connection with no registered nodes, scan every primary instead of the connected node alone |

Per-pattern counts come from the sampled keys:

- **Keys**, **w/ TTL**, **Expiring Soon** and **Stale Keys** are scaled from the sample to an estimate for the whole pattern. A key is stale when its idle time (`OBJECT IDLETIME`) exceeds 24 hours; the count is taken key by key, not derived from the average idle time. Snapshots collected by an agent older than this change show the stale count as N/A; the Stale Keys summary sums the patterns with a known count and shows N/A when none has one. Snapshots stored before this change keep their original values.
- **Hot Keys (in sample)** and **Cold Keys (in sample)** are counts within the sample, not totals: keys whose access frequency is above the pattern average, or below half of it.

Key analytics history follows the standard retention policy (see [Data Retention](#data-retention)): self-hosted installs keep it until a retention window is configured; BetterDB Cloud prunes it at the tier window (Community 7 days, Pro 90, Enterprise 365).

On a cluster, key analytics scans every primary that serves slots, and `KEY_ANALYTICS_SAMPLE_SIZE` applies per primary: through the registered node connections when the connection auto-registers its nodes (see [Cluster Auto-Registration](cluster-auto-registration.md)), and otherwise through short-lived connections it opens to each primary, up to four at a time. Keys are probed a hundred per round trip, so a scan of a server in another region takes seconds rather than minutes.

A connection pointed at a single cluster node therefore reports the whole cluster too. Set `KEY_ANALYTICS_WHOLE_CLUSTER=false` to scan only the connected node, for example when each node is registered by hand as its own connection. Connections through an SSH tunnel or a proxy always scan only the node they reach.

While a key analytics scan runs on a server, and for five seconds after it, anomaly detection leaves the `ops_per_sec`, `input_kbps` and `output_kbps` samples of every connection to that server out: the scan's own commands are many times a quiet server's traffic and would otherwise be reported as a spike on every collection. A real traffic spike is not reported for those three metrics while the scan lasts either: a few seconds for a sampled collection, and the whole run of a **Deep Scan**, which on a large keyspace takes minutes or longer. A spike that outlasts the scan is reported once it ends. On a cluster that replicates from another one (the secondary of an ElastiCache Global Datastore), the nodes that own slots are scanned although they answer `ROLE` as replicas.

The scan runs on its own connection with `CLIENT NO-TOUCH` (Valkey and Redis 7.2+), so it does not reset the idle time it reports. On an older server, or when the ACL denies `CLIENT NO-TOUCH`, the size probes count as an access: sampled keys then read as idle since the previous scan and **Stale Keys** stays at 0. A refusal is remembered until the connection reconnects, so reconnect after granting `CLIENT NO-TOUCH`. When that extra connection cannot be opened at all (for example at `maxclients`), the scan runs on the monitor's main connection for that round and resets idle times the same way.

**Note**: Key analytics features require a Pro tier license.

### AI Features (Experimental)

| Variable                    | Required | Default                  | Description                               |
| --------------------------- | -------- | ------------------------ | ----------------------------------------- |
| `AI_ENABLED`                | No       | `false`                  | Enable AI-powered features (chatbot, RAG) |
| `OLLAMA_BASE_URL`           | No       | `http://localhost:11434` | Ollama API endpoint for LLM inference     |
| `OLLAMA_KEEP_ALIVE`         | No       | `24h`                    | Keep-alive duration for Ollama models     |
| `AI_USE_LLM_CLASSIFICATION` | No       | `false`                  | Use LLM for anomaly classification        |
| `LANCEDB_PATH`              | No       | `./data/lancedb`         | Path to LanceDB vector database           |
| `VALKEY_DOCS_PATH`          | No       | `./data/valkey-docs`     | Path to indexed Valkey documentation      |

**Note**: AI features are experimental and require explicit opt-in. You must have Ollama running locally or accessible at the configured URL.

## Docker Usage

### Building the Image

```bash
pnpm docker:build
```

For multi-arch builds (AMD64 + ARM64):

```bash
docker buildx create --name mybuilder --use --bootstrap
pnpm docker:build:multiarch
```

### Running the Container

#### Basic Setup (Memory Storage)

```bash
docker run -d \
  --name betterdb-monitor \
  -p 3001:3001 \
  -e DB_HOST=your-valkey-host \
  -e DB_PORT=6379 \
  -e DB_PASSWORD=your-password \
  -e BETTERDB_LICENSE_KEY=your-license-key \
  -e STORAGE_TYPE=memory \
  betterdb/monitor
```

**Note**: `STORAGE_TYPE=memory` loses users and sessions on every restart, so the instance returns to the register screen and the next visitor claims the owner account. Use `postgres` (or `sqlite`, outside the default Docker image) once other people can reach it.

#### PostgreSQL Storage

```bash
docker run -d \
  --name betterdb-monitor \
  -p 3001:3001 \
  -e DB_HOST=your-valkey-host \
  -e DB_PORT=6379 \
  -e DB_PASSWORD=your-password \
  -e BETTERDB_LICENSE_KEY=your-license-key \
  -e STORAGE_TYPE=postgres \
  -e STORAGE_URL=postgresql://user:pass@postgres-host:5432/dbname \
  betterdb/monitor
```

#### Turso Storage

```bash
docker run -d \
  --name betterdb-monitor \
  -p 3001:3001 \
  -e DB_HOST=your-valkey-host \
  -e DB_PORT=6379 \
  -e DB_PASSWORD=your-password \
  -e BETTERDB_LICENSE_KEY=your-license-key \
  -e STORAGE_TYPE=turso \
  -e STORAGE_URL=libsql://your-db-your-org.turso.io \
  -e STORAGE_AUTH_TOKEN=your-turso-auth-token \
  betterdb/monitor
```

#### Custom Port

You can run the application on any port by setting the `PORT` environment variable:

```bash
docker run -d \
  --name betterdb-monitor \
  -p 8080:8080 \
  -e PORT=8080 \
  -e DB_HOST=your-valkey-host \
  -e DB_PORT=6379 \
  -e DB_PASSWORD=your-password \
  -e BETTERDB_LICENSE_KEY=your-license-key \
  -e STORAGE_TYPE=memory \
  betterdb/monitor
```

**Note**: `STORAGE_TYPE=memory` loses users and sessions on every restart, so the instance returns to the register screen and the next visitor claims the owner account. Use `postgres` (or `sqlite`, outside the default Docker image) once other people can reach it.

**Important**: When not using `--network host`, the `-p` flag port mapping must match the `PORT` environment variable (e.g., `-p 8080:8080 -e PORT=8080`).

#### Host Network Mode

If your Valkey and PostgreSQL are running on the same host:

```bash
docker run -d \
  --name betterdb-monitor \
  --network host \
  -e DB_HOST=localhost \
  -e DB_PORT=6380 \
  -e DB_PASSWORD=devpassword \
  -e BETTERDB_LICENSE_KEY=your-license-key \
  -e STORAGE_TYPE=postgres \
  -e STORAGE_URL=postgresql://dev:devpass@localhost:5432/postgres \
  betterdb/monitor
```

**Note**: With `--network host`, no `-p` flag is needed. The application uses the `PORT` environment variable directly (default: 3001).

#### Air-Gapped / Offline License

For hosts with no internet access, mount the offline license token and a writable
data volume (see [License Configuration](#license-configuration) for the details):

```bash
# one-time: make the data volume writable by the container's UID (1001)
docker volume create betterdb-data
docker run --rm -v betterdb-data:/d alpine chown 1001:1001 /d

docker run -d \
  --name betterdb-monitor \
  -p 3001:3001 \
  -e DB_HOST=your-valkey-host \
  -e DB_PORT=6379 \
  -e DB_PASSWORD=your-password \
  -v /path/to/betterdb-license.jwt:/run/secrets/betterdb-license.jwt:ro \
  -e BETTERDB_OFFLINE_LICENSE_FILE=/run/secrets/betterdb-license.jwt \
  -v betterdb-data:/app/data \
  -e CVE_ENABLED=false \
  -e AUTH_BROKER_DISABLED=true \
  -e STORAGE_TYPE=memory \
  betterdb/monitor
```

**Note**: `STORAGE_TYPE=memory` loses users and sessions on every restart, so the instance returns to the register screen and the next visitor claims the owner account. Use `postgres` (or `sqlite`, outside the default Docker image) once other people can reach it.

No `BETTERDB_LICENSE_KEY` is set, so the monitor runs **offline**: no license
requests, and telemetry disabled. `CVE_ENABLED=false` stops the CVE scan, which
otherwise still fetches advisories, and `AUTH_BROKER_DISABLED=true` hides the
Google and GitHub sign-in buttons, which send the browser to betterdb.com. Verify with
`curl -b cookies.txt -c cookies.txt http://localhost:3001/api/license/status`
(`source: offline-token`, `mode: offline`, `airGapped: true`); see
[Authenticating API Requests](#authenticating-api-requests) for the cookie.

### Accessing the Application

Once running, access the web interface at:

- **Web UI**: `http://localhost:3001` (or your custom port)
- **Liveness**: `http://localhost:3001/api/health/live`
- **Database health**: `http://localhost:3001/api/health`
- **Prometheus Metrics**: `http://localhost:3001/api/prometheus/metrics`

## HTTP Endpoints

| Endpoint                  | Description                   |
| ------------------------- | ----------------------------- |
| `/`                       | Web UI dashboard              |
| `/api/health`             | Health of one connection's database (see [Health](#health)). Waits on the monitored database, so do not use it as a liveness probe |
| `/api/health/live`        | Liveness: answers once the API is up. A probe that sends no cookie and no `Authorization` header does not touch storage. With user control on, a request that includes either resolves the caller against storage first, so a stalled database can delay it. Probes must omit both. |
| `/api/health/detailed`    | `/api/health` plus uptime, license validation, anomaly detection warm-up and config hazards |
| `/api/health/all`         | Health of every connection, with an overall status. Needs a session when user control is on |
| `/docs`                   | Swagger/OpenAPI documentation |
| `/api/prometheus/metrics` | Prometheus metrics endpoint   |

All API endpoints are prefixed with `/api` when accessed through the web server. The
Swagger UI is the exception: it is served at `/docs`, without the prefix.

### Authenticating API Requests

With user control enabled (the default on self-hosted installs), every API endpoint below
requires a signed-in session; without one the API answers `401`. The `curl` examples
throughout the docs assume a session cookie obtained once:

```bash
# Sign in and store the session cookie
curl -c cookies.txt -X POST http://localhost:3001/api/auth/sign-in/email \
  -H "Content-Type: application/json" \
  -d '{"email": "you@example.com", "password": "your-password"}'

# Send it on every later call; -c saves a renewed session cookie back to the jar
curl -b cookies.txt -c cookies.txt http://localhost:3001/api/connections
```

These routes stay open without a session: `/api/health`, `/api/health/live` and `/api/health/detailed` (but not `/api/health/all`), `/api/version`,
`/api/system/workspace`, `/api/prometheus/metrics`, the Swagger UI at `/docs`, the `/api/auth` and
`/api/invite` routes, and reads under `/api/mcp`. Writes under `/api/mcp` that apply
changes — approving or rejecting cache and memory proposals — need a session too.
The Prometheus metrics endpoint has its own gate on top of this: it can be turned off
with `PROMETHEUS_METRICS_ENABLED=false` and guarded with a `PROMETHEUS_METRICS_TOKEN`
bearer credential (see [Prometheus Metrics](./prometheus-metrics.md)).

Set `WORKSPACE_DISABLED=true` to run without user control, in which case every endpoint
is reachable without signing in.

Sessions are cached in a signed cookie for 30 seconds, so a role change or a removed
member takes effect within that window rather than on the next request.

### Health

| Endpoint           | Method | Description |
| ------------------ | ------ | ----------- |
| `/health`          | GET    | Health of one connection's database: `X-Connection-Id`, or the default connection. It pings the database with a 5 second timeout, so it waits while the database stalls. It answers `200` with `status` set to `connected`, `disconnected`, `waiting` or `error`; it does not check the storage backend |
| `/health/live`     | GET    | Liveness of the API process: `{"status":"ok"}`, with no database or storage call. Use it for liveness, startup and readiness probes. The Docker image's health check uses it |
| `/health/detailed` | GET    | The same as `/health`, plus uptime, license validation, anomaly detection warm-up and config hazards |
| `/health/all`      | GET    | Every connection's health, with an overall status of `healthy`, `degraded`, `unhealthy` or `waiting`. `waiting` means there is no connection yet, or every connection is an OpenTelemetry connection with no sample yet. Answers `401` without a session when user control is on |

Without a session, when user control is on, `/health` answers with the status only: no host, port, version or capabilities. `/health/detailed` adds only uptime, the timestamp and whether the license is validated.

### Version

| Endpoint   | Method | Description                                          |
| ---------- | ------ | ---------------------------------------------------- |
| `/version` | GET    | Current and latest version info, update availability |

### Settings

| Endpoint          | Method | Description                                           |
| ----------------- | ------ | ----------------------------------------------------- |
| `/settings`       | GET    | Get current application settings                      |
| `/settings`       | PUT    | Update application settings                           |
| `/settings/reset` | POST   | Reset settings to defaults from environment variables |

### Audit Trail

| Endpoint             | Method | Description                                     |
| -------------------- | ------ | ----------------------------------------------- |
| `/audit/entries`     | GET    | Get ACL audit log entries with optional filters |
| `/audit/stats`       | GET    | Get aggregated audit statistics                 |
| `/audit/failed-auth` | GET    | Get failed authentication attempts              |
| `/audit/by-user`     | GET    | Get audit entries for a specific username       |

### Client Analytics

| Endpoint                                 | Method | Description                                    |
| ---------------------------------------- | ------ | ---------------------------------------------- |
| `/client-analytics/snapshots`            | GET    | Get historical client connection snapshots     |
| `/client-analytics/timeseries`           | GET    | Get aggregated client counts over time         |
| `/client-analytics/stats`                | GET    | Get client analytics statistics                |
| `/client-analytics/history`              | GET    | Get connection history for specific client     |
| `/client-analytics/cleanup`              | DELETE | Manually trigger cleanup of old data           |
| `/client-analytics/command-distribution` | GET    | Get command frequency distribution by client   |
| `/client-analytics/idle-connections`     | GET    | Identify connections idle for extended periods |
| `/client-analytics/buffer-anomalies`     | GET    | Detect clients with unusual buffer sizes       |
| `/client-analytics/activity-timeline`    | GET    | Get activity over time for correlation         |
| `/client-analytics/spike-detection`      | GET    | Automatically detect unusual activity spikes   |

`/client-analytics/stats` without `startTime`/`endTime` covers the last `CLIENT_ANALYTICS_WINDOW_MS` (default 24 hours) and is served from the 5-minute rollups. With an explicit range (a missing `endTime` means now; a missing `startTime` means one window before `endTime`), spans up to 6 hours for a single connection are computed exactly from raw snapshots. Longer spans, and any range without a connection header, are served from the rollups and are aligned to 5-minute bucket boundaries: a range edge inside a bucket includes the whole bucket. With an explicit range, peak connections, the unique name/user/IP counts and the per-name/per-user figures all describe the requested range. Without a range, for a single connection, the headline `peakConnections`/`peakTimestamp` cover the whole rollup retention (`CLIENT_ANALYTICS_ROLLUP_RETENTION_DAYS`, default 90 days), while the unique counts, average age and per-name/per-user figures (including their peaks) cover the window.

`/client-analytics/history` defaults `startTime` to one window before `endTime` when it is omitted, and `/client-analytics/idle-connections` looks at the last window instead of all history. The other analysis endpoints keep their existing 1-hour or 24-hour defaults.

### Metrics

| Endpoint                              | Method | Description                                        |
| ------------------------------------- | ------ | -------------------------------------------------- |
| `/metrics/info`                       | GET    | Parsed INFO command output                         |
| `/metrics/slowlog`                    | GET    | Slowlog entries                                    |
| `/metrics/slowlog/length`             | GET    | Current slowlog length                             |
| `/metrics/slowlog`                    | DELETE | Reset slowlog                                      |
| `/metrics/slowlog/patterns`           | GET    | Aggregated slowlog pattern analysis                |
| `/metrics/commandlog`                 | GET    | Commandlog entries (Valkey 8.1+)                   |
| `/metrics/commandlog/length`          | GET    | Commandlog length (Valkey 8.1+)                    |
| `/metrics/commandlog`                 | DELETE | Reset commandlog (Valkey 8.1+)                     |
| `/metrics/commandlog/patterns`        | GET    | Commandlog pattern analysis (Valkey 8.1+)          |
| `/metrics/latency/latest`             | GET    | Latest latency monitoring events                   |
| `/metrics/latency/history/:eventName` | GET    | Latency history for specific event                 |
| `/metrics/latency/histogram`          | GET    | Latency histogram for commands                     |
| `/metrics/latency/doctor`             | GET    | Automated latency analysis report                  |
| `/metrics/latency`                    | DELETE | Reset latency monitoring data                      |
| `/metrics/memory/stats`               | GET    | Detailed memory usage statistics                   |
| `/metrics/memory/doctor`              | GET    | Automated memory analysis report                   |
| `/metrics/clients`                    | GET    | List of currently connected clients                |
| `/metrics/clients/:id`                | GET    | Information about specific client                  |
| `/metrics/clients`                    | DELETE | Terminate client connections                       |
| `/metrics/acl/log`                    | GET    | ACL security log entries                           |
| `/metrics/acl/log`                    | DELETE | Clear ACL log                                      |
| `/metrics/role`                       | GET    | Replication role and status                        |
| `/metrics/cluster/info`               | GET    | Cluster information and status                     |
| `/metrics/cluster/nodes`              | GET    | Information about all cluster nodes                |
| `/metrics/cluster/slot-stats`         | GET    | Per-slot statistics (Valkey 8.0+)                  |
| `/metrics/config`                     | GET    | Configuration values matching pattern (admin only) |
| `/metrics/config/:parameter`          | GET    | Value of specific config parameter (admin only)    |
| `/metrics/dbsize`                     | GET    | Number of keys in current database                 |
| `/metrics/lastsave`                   | GET    | Unix timestamp of last RDB save                    |

### Prometheus

| Endpoint                  | Method | Description                               |
| ------------------------- | ------ | ----------------------------------------- |
| `/api/prometheus/metrics` | GET    | Prometheus-formatted metrics for scraping |

Returns 401 when `PROMETHEUS_METRICS_TOKEN` is set and the scrape omits it, and 404 when `PROMETHEUS_METRICS_ENABLED=false`.

## Runtime Settings

The following settings can be modified at runtime via the `/settings` API endpoint without requiring an application restart:

| Setting                         | Default   | Description                                              |
| ------------------------------- | --------- | -------------------------------------------------------- |
| `auditPollIntervalMs`           | `60000`   | ACL audit log polling interval (milliseconds)            |
| `clientAnalyticsPollIntervalMs` | `60000`   | Client analytics data collection interval (milliseconds) |
| `anomalyPollIntervalMs`         | `1000`    | Anomaly detection polling interval (milliseconds)        |
| `anomalyCacheTtlMs`             | `3600000` | Anomaly detection cache TTL (milliseconds)               |
| `anomalyPrometheusIntervalMs`   | `30000`   | Prometheus summary update interval (milliseconds)        |

### Example: Update Settings

```bash
curl -b cookies.txt -c cookies.txt -X PUT http://localhost:3001/api/settings \
  -H "Content-Type: application/json" \
  -d '{
    "auditPollIntervalMs": 30000,
    "clientAnalyticsPollIntervalMs": 45000
  }'
```

Settings are persisted to the storage backend (PostgreSQL or SQLite) and survive restarts. When using `STORAGE_TYPE=memory`, settings revert to environment variable defaults on restart.

## Container Management

### View Logs

```bash
docker logs -f betterdb-monitor
```

### Stop Container

```bash
docker stop betterdb-monitor
```

### Remove Container

```bash
docker rm betterdb-monitor
```

### Replace Running Container

Automatically remove existing container and start a new one:

```bash
docker rm -f betterdb-monitor 2>/dev/null; docker run -d \
  --name betterdb-monitor \
  -p 3001:3001 \
  -e DB_HOST=your-valkey-host \
  -e DB_PORT=6379 \
  -e DB_PASSWORD=your-password \
  -e BETTERDB_LICENSE_KEY=your-license-key \
  -e STORAGE_TYPE=postgres \
  -e STORAGE_URL=postgresql://user:pass@postgres-host:5432/dbname \
  betterdb/monitor
```

### Inspect Container

```bash
# View container details
docker inspect betterdb-monitor

# View container stats
docker stats betterdb-monitor

# View container port mappings
docker port betterdb-monitor
```

## Docker Image Details

- **Base Image**: `node:26-alpine`
- **Size**: ~188MB (optimized, no build tools)
- **Platforms**: `linux/amd64`, `linux/arm64`
- **Contains**: Backend API + Frontend static files (served by Fastify)
- **Excluded**: SQLite support (use PostgreSQL, Turso or Memory storage)

## Health Check

The Docker image includes a built-in health check that runs every 30 seconds:

```bash
# View health status
docker inspect --format='{{json .State.Health}}' betterdb-monitor
```

The health check requests `/api/health/live` on the configured `PORT`, so it validates that the HTTP server is responding, not the monitored database.
