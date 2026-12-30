---
title: Getting Started in Production
nav_order: 2.1
---

# Getting Started in Production

This guide is for an engineer who has BetterDB Monitor installed and wants to point it at a Valkey or Redis server they care about. Pick your setup, work through the checklist in [Before you start](#before-you-start), run the block for your setup and check the install. [Your first 15 minutes](#your-first-15-minutes) lists the pages to open first.

The quick start commands on the [Home](index.md) and [Docker](install/docker.md) pages keep everything in memory. That is fine for a trial, not for production.

## Table of Contents

- [Pick your setup](#pick-your-setup)
- [Before you start](#before-you-start)
- [Put HTTPS in front](#put-https-in-front)
- [Before you run a block](#before-you-run-a-block)
- [Standalone](#standalone)
- [Sentinel](#sentinel)
- [Cluster](#cluster)
- [Managed services](#managed-services)
- [Check the install](#check-the-install)
- [Set up alerts](#set-up-alerts)
- [Your first 15 minutes](#your-first-15-minutes)
- [Hook up the rest](#hook-up-the-rest)
- [Letting BetterDB fix things](#letting-betterdb-fix-things)

## Pick your setup

| If you run | Go to |
| ---------- | ----- |
| One server, or a primary with replicas | [Standalone](#standalone) |
| Sentinel in front of a primary and replicas | [Sentinel](#sentinel) |
| Valkey or Redis Cluster | [Cluster](#cluster) |
| Upstash, Redis Cloud, AWS ElastiCache or AWS MemoryDB | [Managed services](#managed-services) |

Not sure? Ask the server:

```bash
valkey-cli -h your-valkey-host -p 6379 --user your-user --askpass INFO server
```

It asks for the password. Leave out `--user` and `--askpass` when the server has no password. Do not pipe the output into `grep`: `--askpass` then waits without showing a prompt.

Look for the mode near the top of the output: Valkey reports `server_mode`, Redis reports `redis_mode`. `standalone` means [Standalone](#standalone), `cluster` means [Cluster](#cluster), and `sentinel` (usually on port 26379) means you are talking to a Sentinel, so go to [Sentinel](#sentinel). On a standalone server, `INFO replication` shows `connected_slaves` above 0 if it has replicas.

Whichever it is, work through [Before you start](#before-you-start) first.

## Before you start

These apply to every mode. The `docker run` block in each mode section already sets the variables named here, except `AUTH_SECRET` and `WORKSPACE_DISABLED`.

- [ ] **Persistent storage.** Set `STORAGE_TYPE=postgres` and `STORAGE_URL`. The default, `memory`, loses users, sessions, settings and history on every restart, and keeps history in the process until then, so memory use keeps growing. The default Docker image has no SQLite support: use PostgreSQL, or Turso. See [Storage Backend](configuration.md#storage-backend).
- [ ] **A retention window.** Self-hosted BetterDB keeps history forever until you set a window. Set **Retention window (days)** under **Settings → Data Retention**. 30 days is a starting point, nothing more: adjust it to your disk and to how far back you look. `LOCAL_RETENTION_DAYS` sets it only when the install is new. After that the Settings page owns the value. See [Data Retention](configuration.md#data-retention).
- [ ] **A volume for `/app/data`.** It holds the license state, the instance id and, unless you set `AUTH_SECRET`, the secret that signs sessions and the tokens of self-hosted BetterDB Agents. Without a volume, every new container signs everyone out, makes every Agent token invalid, and loses a license activated in the UI. A new container is made on every upgrade, and whenever you remove the container and run it again. The blocks below use a named volume, `betterdb-data`, which Docker creates writable for the container. If you mount a host directory instead, make it writable for uid 1001 first, for example `sudo chown 1001:1001 /your/host/dir`. See [License Configuration](configuration.md#license-configuration).
- [ ] **`ENCRYPTION_KEY`.** Encrypts the stored connection passwords, TLS keys and SSH secrets. Without it they are stored in plaintext. Connections saved before you set it are encrypted at the next start. The secrets file in [Before you run a block](#before-you-run-a-block) gets a random one. Keep a copy in a secrets manager: if it is lost or changed, the connections added in the UI or the API are not connected again until the original key is back, and there is no way to recover them. The connection set by `DB_HOST` and its node connections are rebuilt from the environment. See [Security](configuration.md#security).
- [ ] **The owner account.** On a new install, the first person to open the UI registers as the owner. Set `AUTH_BOOTSTRAP_EMAIL` and `AUTH_BOOTSTRAP_PASSWORD` to create the owner at startup instead, or the `_FILE` forms to read them from mounted secrets. They only create the owner on the first start. After it, change the password and remove them (see [Check the install](#check-the-install)). See [Creating the owner at startup](user-control.md#creating-the-owner-at-startup).

  If you want no sign-in at all, set `WORKSPACE_DISABLED=true` instead. It turns user control off: no login, no roles, no Team page. Anyone who can reach BetterDB then has full access, so use it only behind your own access controls. It cannot be combined with `AUTH_BOOTSTRAP_*`, so leave those out. See [Turning user control off](user-control.md#turning-user-control-off).
- [ ] **HTTPS and the public URL.** Serve BetterDB over HTTPS: signing in sends a password and gets a session cookie back. The blocks below publish BetterDB on `127.0.0.1` only, so nothing outside the host reaches it directly, and a TLS proxy on the same host serves it (see [Put HTTPS in front](#put-https-in-front)). Set `AUTH_PUBLIC_URL` to the address people open, `https://monitor.example.com` in the blocks. Sign-in works only from that address, and with `https://` the session cookies are marked `Secure`. Set `FRONTEND_URL` to the same address: alert messages use it for their links, and it does not affect sign-in. Set `TRUST_PROXY` to the one address BetterDB sees the proxy at, `172.17.0.1` in the blocks, so client IPs, rate limits and the activity log see the browser's address. It also accepts a CIDR, a comma-separated list, or `true`, which trusts every address that connects: use `true` only when BetterDB can be reached through the proxy alone (see `TRUST_PROXY` under [Security](configuration.md#security)). A number, such as a hop count, is ignored with a warning, and a host name or other text stops BetterDB from starting. See [Running behind HTTPS](user-control.md#running-behind-https).
- [ ] **A read-only database user.** BetterDB does not need an admin user. Start from the [read-only monitoring user](minimum-acl.md#read-only-monitoring-user). Each mode section says what differs.
- [ ] **`maxmemory` on the database.** The `memory.critical` alert compares used memory with `maxmemory`. When `maxmemory` is 0 (no limit), it is never sent. Check with `INFO memory`.
- [ ] **One instance only.** Run one BetterDB per storage database. Two instances would poll and alert twice. Let your platform restart the one you have. See the [FAQ](faq.md#can-i-run-multiple-betterdb-instances).
- [ ] **Health probes.** Use `/api/health/live` for liveness and readiness. It answers once the API is up and checks nothing else. `/api/health` waits on the monitored database, so a stalled database would fail the probe and restart BetterDB, or take it out of service, when you need it most. Probes must send no cookie and no `Authorization` header. The Docker image's built-in health check already uses `/api/health/live`, and so do the Helm chart's three probes in chart versions after 0.63.0. On chart 0.63.0 and earlier, override them with `--set livenessProbe.httpGet.path=/api/health/live --set startupProbe.httpGet.path=/api/health/live --set readinessProbe.httpGet.path=/api/health/live`. See [HTTP Endpoints](configuration.md#http-endpoints).

## Put HTTPS in front

The blocks publish BetterDB on `127.0.0.1:3001`. Run a TLS proxy on the same host in front of it. With [Caddy](https://caddyserver.com/docs/install), which gets and renews a certificate for the name itself, this `Caddyfile` is enough:

```
monitor.example.com {
    reverse_proxy 127.0.0.1:3001
}
```

`monitor.example.com` must resolve to the host, and ports 80 and 443 must be reachable from the internet for the certificate. You can set the proxy up before BetterDB runs: it answers `502` until then.

Caddy reaches the published port through Docker, so BetterDB sees it at the gateway address of Docker's default bridge network. That is `172.17.0.1` on most hosts, the `TRUST_PROXY` value in the blocks. Check yours, and use it in place of `172.17.0.1` if it differs:

```bash
docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}'
```

**A local trial without HTTPS.** Set both URLs to `http://localhost:3001` and leave out `TRUST_PROXY`. Reach BetterDB through an SSH tunnel from your own machine, `ssh -L 3001:127.0.0.1:3001 you@your-monitor-host`, and open `http://localhost:3001`. Sign-in works only on that address, and the cookies are not marked `Secure`, so use this for a trial only.

## Before you run a block


- Create a PostgreSQL user for BetterDB and a database it owns. In `psql`, connected as a superuser such as `postgres`:

  ```sql
  CREATE ROLE betterdb WITH LOGIN;
  \password betterdb
  CREATE DATABASE betterdb OWNER betterdb;
  ```

  `\password` asks for the password, so it does not end up in your `psql` history. In `STORAGE_URL`, URL-encode the special characters of the user name and password: `@` becomes `%40`, `:` becomes `%3A`, `/` becomes `%2F` and `#` becomes `%23`. A password made with `openssl rand -hex 32` has none.
- Put the secrets in a file that only you can read, and pass it with `--env-file`. These commands create it and write a random `ENCRYPTION_KEY` and a random password for the owner into it:

  ```bash
  touch betterdb.env
  chmod 600 betterdb.env
  printf 'ENCRYPTION_KEY=%s\nAUTH_BOOTSTRAP_PASSWORD=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 16)" >> betterdb.env
  ```

  Then add the lines your mode section shows, with an editor. To look up the owner's password for the first sign-in:

  ```bash
  grep '^AUTH_BOOTSTRAP_PASSWORD=' betterdb.env | cut -d= -f2-
  ```

  Write each line as `NAME=value`, with no quotes: Docker keeps quotes as part of the value. The file keeps the secrets out of your shell history. It does not keep them out of `docker inspect`, which shows every variable of the container to anyone who can run Docker commands on the host.
- Replace every `your-...` value, every `CHANGE_ME` and `you@example.com`. BetterDB starts with the placeholders left in, so check them first.
- The blocks pin the image to `betterdb/monitor:X.Y.Z-no-ai`. Replace `X.Y.Z` with the release you run, from the [release notes](updating.md#release-notes). `latest` moves to a new release whenever the image is pulled again. See [Image variants](install/docker.md#image-variants).
- Leave out `BETTERDB_LICENSE_KEY` if you have no license.
- To keep `AUTH_BOOTSTRAP_PASSWORD` out of `docker inspect` too, mount a file and set `AUTH_BOOTSTRAP_PASSWORD_FILE` in its place, for example `-v /your/secrets/owner-password:/run/secrets/owner-password:ro -e AUTH_BOOTSTRAP_PASSWORD_FILE=/run/secrets/owner-password`, and leave `AUTH_BOOTSTRAP_PASSWORD` out of `betterdb.env`. Do not set both. The file must be readable by uid 1001: a file the container cannot read stops BetterDB from starting.
- If you started the quick start container, remove it with `docker rm -f betterdb`. It kept everything in memory.

For Kubernetes, start from the production profile in the [Kubernetes guide](install/kubernetes.md#override-default-values), and take the rest from your setup's block below:

- Set `db.username`, `db.port` and `db.tls` from the block's `DB_USERNAME`, `DB_PORT` and `DB_TLS`.
- Add the block's `SENTINEL_AUTO_REGISTER_NODES` or `CLUSTER_AUTO_REGISTER_NODES`, `DB_NODE_*` and `LOCAL_RETENTION_DAYS` under `extraEnv`.
- Do not add `AUTH_BOOTSTRAP_*` to `extraEnv`. The profile creates the owner through `auth.bootstrapAdmin`, and both forms together stop the pod from starting. For no sign-in, remove `auth.bootstrapAdmin` and set `WORKSPACE_DISABLED`.
- The profile's ingress serves HTTPS. Set `AUTH_PUBLIC_URL` and `FRONTEND_URL` to its `https://` address, and `TRUST_PROXY` to the ingress controller's address, not `172.17.0.1`.
- The chart takes `storage.type` `postgres` or `memory`, not Turso.

## Standalone

**Use this if:** the mode is `standalone`, with or without replicas.

**Database user:** the [read-only monitoring user](minimum-acl.md#read-only-monitoring-user) as it is. If the primary has replicas you want to monitor, create the same user on each replica too.

**Test the login** from the host where BetterDB will run, before you start it:

```bash
docker run --rm -it valkey/valkey:8.1 valkey-cli -h your-valkey-host -p 6379 --user betterdb --askpass INFO server
```

It asks for the password. `# Server` and the server's details mean the user works. `WRONGPASS` means the user name or password is wrong, `NOPERM` that the user lacks a command, and `Could not connect` or a timeout that the host cannot be reached from a container. Test each replica you add the same way.

**Config:** add to `betterdb.env`:

```
DB_PASSWORD=CHANGE_ME
STORAGE_URL=postgresql://betterdb:CHANGE_ME@your-postgres-host:5432/betterdb
BETTERDB_LICENSE_KEY=your-license-key
```

```bash
docker run -d --name betterdb --restart unless-stopped \
  -p 127.0.0.1:3001:3001 \
  -v betterdb-data:/app/data \
  --env-file betterdb.env \
  -e DB_HOST=your-valkey-host \
  -e DB_PORT=6379 \
  -e DB_USERNAME=betterdb \
  -e STORAGE_TYPE=postgres \
  -e LOCAL_RETENTION_DAYS=30 \
  -e AUTH_BOOTSTRAP_EMAIL=you@example.com \
  -e AUTH_PUBLIC_URL=https://monitor.example.com \
  -e FRONTEND_URL=https://monitor.example.com \
  -e TRUST_PROXY=172.17.0.1 \
  betterdb/monitor:X.Y.Z-no-ai
```

**Replicas:** BetterDB connects only to `DB_HOST` and does not find replicas by itself. From the primary you still get the number of connected replicas in the Prometheus export (`betterdb_connected_slaves`), and, on Pro, `replication.divergence` alerts, which read the primary's `INFO replication`. Add each replica as its own connection (**+ Add Connection** in the connection selector) to also get:

- its own slow log, latency, client and memory history;
- `instance.down` when the replica stops answering, from a webhook created for the replica's connection (see [Set up alerts](#set-up-alerts));
- `replication.lag` (Pro), which is read from the replica itself.

**Check it worked:** open `https://monitor.example.com` and sign in with the bootstrap email and the password from `betterdb.env`. The Dashboard shows Operations/sec, Connected Clients and Memory Used for the server. Then do the checks in [Check the install](#check-the-install).

**Watch first:**

- memory against `maxmemory`, and Evicted Keys on the Dashboard;
- the Slow Log, for commands that block the server;
- on replicas, `master_link_status` in `INFO replication`. The `replication.lag` alert (Pro) is sent only while the link is up, so it does not replace this check.

## Sentinel

**Use this if:** Sentinel watches a primary and its replicas and handles failover.

**Database user:** you need two users, and each pair of variables goes to one of them.

| Variables | Log in to | User |
| --------- | --------- | ---- |
| `DB_USERNAME`, `DB_PASSWORD` | The Sentinels | The [Sentinel user](minimum-acl.md#sentinel) |
| `DB_NODE_USERNAME`, `DB_NODE_PASSWORD` | The primaries and replicas Sentinel reports | The [read-only monitoring user](minimum-acl.md#read-only-monitoring-user), on every data node |

The two users can have the same name, as here, but they live on different servers. Set both node variables, even when the data nodes use the same user and password as the Sentinels:

- The checks the Sentinel connection's Anomaly Detection runs on the primaries use only the node variables. With neither set, those checks are off. While no node connection reaches the primaries either, Anomaly Detection shows **Sentinel data nodes not covered**.
- The node connections fall back to `DB_USERNAME` and `DB_PASSWORD`. The Sentinel's password is then sent to every address the Sentinel reports, and the connections stay disconnected where the data nodes do not accept it.

See [Data node credentials](sentinel-auto-registration.md#data-node-credentials).

**Test the logins** from the host where BetterDB will run, before you start it. First the Sentinel user, which lists the primaries this Sentinel watches:

```bash
docker run --rm -it valkey/valkey:8.1 valkey-cli -h your-sentinel-host -p 26379 --user betterdb --askpass SENTINEL MASTERS
```

Then the data node user, on each primary and replica, at the address Sentinel reports for it (`ip` and `port` in the output above, and in `SENTINEL REPLICAS your-primary-name`). BetterDB connects to those addresses:

```bash
docker run --rm -it valkey/valkey:8.1 valkey-cli -h your-primary-host -p 6379 --user betterdb --askpass INFO replication
```

`WRONGPASS` means the user name or password is wrong, `NOPERM` that the user lacks a command, and `Could not connect` or a timeout that the address cannot be reached from a container.

**Config:** point `DB_HOST` at one Sentinel, not at the primary.

Add to `betterdb.env`:

```
DB_PASSWORD=CHANGE_ME
DB_NODE_PASSWORD=CHANGE_ME
STORAGE_URL=postgresql://betterdb:CHANGE_ME@your-postgres-host:5432/betterdb
BETTERDB_LICENSE_KEY=your-license-key
```

```bash
docker run -d --name betterdb --restart unless-stopped \
  -p 127.0.0.1:3001:3001 \
  -v betterdb-data:/app/data \
  --env-file betterdb.env \
  -e DB_HOST=your-sentinel-host \
  -e DB_PORT=26379 \
  -e DB_USERNAME=betterdb \
  -e DB_NODE_USERNAME=betterdb \
  -e SENTINEL_AUTO_REGISTER_NODES=true \
  -e STORAGE_TYPE=postgres \
  -e LOCAL_RETENTION_DAYS=30 \
  -e AUTH_BOOTSTRAP_EMAIL=you@example.com \
  -e AUTH_PUBLIC_URL=https://monitor.example.com \
  -e FRONTEND_URL=https://monitor.example.com \
  -e TRUST_PROXY=172.17.0.1 \
  betterdb/monitor:X.Y.Z-no-ai
```

**Check it worked:** sign in at `https://monitor.example.com`. The connection selector shows the Sentinel connection with one connection for each primary and replica under it, named `<seed name> · host:port`. Without `SENTINEL_AUTO_REGISTER_NODES=true` only the Sentinel connection exists: the primaries and replicas get no connections and no history of their own. The flag must be the lowercase word `true`. If the node connections show as disconnected, the most common reason is that Sentinel reports addresses BetterDB cannot reach, such as container-internal ones. See [Reachability](sentinel-auto-registration.md#reachability). Then do the checks in [Check the install](#check-the-install).

**Watch first:**

- which node is the primary: after a failover the connections change roles in place and keep their history;
- memory and the Slow Log on the primary's connection;
- the replicas' connections, for a link to the primary that is down.

## Cluster

**Use this if:** the mode is `cluster`.

**Database user:** create the [read-only monitoring user](minimum-acl.md#read-only-monitoring-user) on every node. BetterDB opens its own connection to each node it finds, with the same username and password.

**Test the login** from the host where BetterDB will run, before you start it:

```bash
docker run --rm -it valkey/valkey:8.1 valkey-cli -h your-cluster-node-host -p 6379 --user betterdb --askpass CLUSTER NODES
```

Each line of the output starts with a node's id and the address it announces. BetterDB connects to those addresses, so run the same test against one of them as well. `WRONGPASS` means the user name or password is wrong, `NOPERM` that the user lacks a command, and `Could not connect` or a timeout that the address cannot be reached from a container.

**Config:** point `DB_HOST` at any one node.

Add to `betterdb.env`:

```
DB_PASSWORD=CHANGE_ME
STORAGE_URL=postgresql://betterdb:CHANGE_ME@your-postgres-host:5432/betterdb
BETTERDB_LICENSE_KEY=your-license-key
```

```bash
docker run -d --name betterdb --restart unless-stopped \
  -p 127.0.0.1:3001:3001 \
  -v betterdb-data:/app/data \
  --env-file betterdb.env \
  -e DB_HOST=your-cluster-node-host \
  -e DB_PORT=6379 \
  -e DB_USERNAME=betterdb \
  -e CLUSTER_AUTO_REGISTER_NODES=true \
  -e STORAGE_TYPE=postgres \
  -e LOCAL_RETENTION_DAYS=30 \
  -e AUTH_BOOTSTRAP_EMAIL=you@example.com \
  -e AUTH_PUBLIC_URL=https://monitor.example.com \
  -e FRONTEND_URL=https://monitor.example.com \
  -e TRUST_PROXY=172.17.0.1 \
  betterdb/monitor:X.Y.Z-no-ai
```

**Check it worked:** sign in at `https://monitor.example.com`. The **Nodes** tab of the **Cluster** page lists every node, and the connection selector shows one connection for each of the other nodes under the one you added, named `<seed name> · host:port`. Without `CLUSTER_AUTO_REGISTER_NODES=true`, BetterDB keeps history for the node in `DB_HOST` only, and the other nodes show **Not collected**. The flag must be the lowercase word `true`. If the node connections show as disconnected, the most common reason is that the nodes announce addresses BetterDB cannot reach, such as Docker or NAT addresses. Set `cluster-announce-ip` and `cluster-announce-port` on the nodes. See [Credentials and addressing](cluster-auto-registration.md#credentials-and-addressing), and [TLS certificates](cluster-auto-registration.md#tls-certificates) if the certificates name hosts only. Then do the checks in [Check the install](#check-the-install).

**Watch first:**

- the **Cluster** page: node state and slot coverage;
- memory on each primary, since one shard can fill up before the others;
- the Slow Log on each node's connection.

## Managed services

**Use this if:** a provider runs the server for you.

Follow the provider guide for the connection. When you run BetterDB yourself, the checklist in [Before you start](#before-you-start) still applies. The provider guides' `docker run` commands keep everything in memory: take the connection settings from the guide, and put them in the [Standalone](#standalone) or [Cluster](#cluster) block.

Use the user the provider gives you. Upstash, and ElastiCache with an AUTH token, use `default`: set `DB_USERNAME=default`, or BetterDB cannot log in. ElastiCache, MemoryDB and Redis Cloud create users in their own console or API, not with `ACL SETUSER`. Give the user the [read-only monitoring user](minimum-acl.md#read-only-monitoring-user)'s commands where the provider allows it. Add `--tls` to the login test when in-transit encryption is on.

| Provider | Guide | What the provider blocks |
| -------- | ----- | ------------------------ |
| Upstash | [Upstash](providers/upstash.md) | `CONFIG GET`, COMMANDLOG |
| Redis Cloud | [Redis Cloud](providers/redis-cloud.md) | `CONFIG GET` and `MONITOR` depend on the plan |
| AWS ElastiCache | [AWS ElastiCache](providers/aws-elasticache.md) | `CONFIG GET`, `MONITOR`, limited `CLIENT LIST` |
| AWS MemoryDB | [AWS MemoryDB](providers/aws-memorydb.md) | `CONFIG GET`, `MONITOR`, limited `CLIENT LIST` |

BetterDB notices a blocked command and turns off only the feature that needs it. See [Managed providers](minimum-acl.md#managed-providers). ElastiCache and MemoryDB are reachable only from inside the VPC. Their guides connect from a BetterDB Cloud workspace through the [BetterDB Agent](agent-connection.md). To run BetterDB yourself instead, run it on a host inside the VPC and use the [Standalone](#standalone) or [Cluster](#cluster) block, with `-e DB_TLS=true` when in-transit encryption is on. MemoryDB always runs in cluster mode with TLS, so use the Cluster block with `-e DB_TLS=true`. Node auto-registration needs such a direct connection: connections through the Agent never register nodes. See [Managed cluster-mode caches](cluster-auto-registration.md#managed-cluster-mode-caches-aws-elasticache).

When you run BetterDB yourself, then do the checks in [Check the install](#check-the-install).

## Check the install

Do these after the checks in your setup's section:

1. Change the owner's password, as in [After the first start](user-control.md#after-the-first-start). This signs out every session, so sign in again with the new password.
2. Run `docker rm -f betterdb`, then run your block again without the `AUTH_BOOTSTRAP_EMAIL` line, with `AUTH_BOOTSTRAP_PASSWORD` removed from `betterdb.env`, and without the secret file's `-v` line if you used the `_FILE` form. This is what an upgrade does. `docker restart` is not enough, because it keeps the container's files.
3. Check that you are still signed in and the history is still there. Then delete the secret file, if you used one.

On Kubernetes, step 2 is `kubectl -n betterdb rollout restart deployment/betterdb-monitor`. Keep the owner's Secret while `auth.bootstrapAdmin` names it. With `WORKSPACE_DISABLED=true` there is no sign-in: skip step 1, and check only the history in step 3.

If the Dashboard stays empty, run `docker logs betterdb`. `WRONGPASS` means the username or password is wrong. A connection error most often means the server is not reachable from inside the container: `localhost` there is the container itself. See [Docker](install/docker.md).

## Set up alerts

Start with four events. All of them are free.

| Event | Sent when |
| ----- | --------- |
| `instance.down` | A connection stops answering |
| `memory.critical` | Used memory passes 90% of `maxmemory`. Never sent when `maxmemory` is 0 |
| `writes.rejected` | The server refuses writes, for example on OOM or a failed save |
| `connection.critical` | Connections pass 90% of `maxclients` |

Also tick `instance.up` and `writes.recovered` to hear when it is over.

A webhook belongs to the connection selected in the connection selector when you create it, and receives that connection's events. That includes the node connections of a Sentinel or cluster, and the replicas you added, so select each connection in turn and create the webhook for it. A node that comes back at a new address, such as a pod with a new IP, gets a new connection with no webhook: create one for it too.

To send them to Slack:

1. In Slack, create an app, turn on **Incoming Webhooks** and add one to a channel. Copy its URL.
2. In BetterDB, open **Webhooks** in the sidebar (admins only) and click **Create Webhook**.
3. Enter a **Name** and paste the **URL**. Set **Payload format** to **Slack (Block Kit)**. BetterDB suggests it for a Slack URL.
4. Under **Events to Subscribe**, tick **Instance Down**, **Memory Critical**, **Writes Rejected** and **Connection Critical**, and **Instance Up** and **Writes Recovered**.
5. The 90% thresholds are under **Advanced Configuration → Alert Thresholds**.
6. Click **Create Webhook**, then **Test** on the webhook in the list.

`FRONTEND_URL` gives messages a **View in BetterDB** link. Discord, PagerDuty, Microsoft Teams and Google Chat have their own payload formats. See [Payload Format](webhooks.md#payload-format). A receiver on a private address is blocked until you allow it: see [Receivers on a private network](webhooks.md#receivers-on-a-private-network).

On Pro, add these:

- `anomaly.detected`, `slowlog.threshold` and `replication.lag`, on every connection's webhook. Some anomalies are raised for a whole cluster and reach the webhooks of several connections, so they arrive more than once.
- `replication.lag` counts the seconds since the replica last heard from the primary. On a quiet primary that reaches 10 between the primary's pings, so raise **Replication Lag (seconds)** under **Alert Thresholds** above the primary's `repl-ping-replica-period` (10 by default).
- On a cluster, `cluster.failover` on the webhook of the connection you added only. Every connection of the cluster receives it, so on more webhooks it arrives once per connection.
- On Sentinel, `failover.started` and `failover.completed`.

Which events reach several connections is in [Webhooks and Connections](configuration.md#webhooks-and-connections). The full list is in [Event Types](webhooks.md#event-types).

## Your first 15 minutes

Open these pages in order, on the connection you added. On Sentinel, open the primary's connection instead of the Sentinel's.

1. **Dashboard.** *Is the server healthy right now?* Normal looks like steady Operations/sec, a stable Hit Rate and flat Evicted Keys. Worry when Connected Clients climbs without stopping, or Evicted Keys climbs on a server that is not a cache. On a cluster, also open **Cluster** to see every node and its slots.
2. **Memory, `maxmemory` and the eviction policy.** *How close is the server to its limit, and what happens there?* Run `INFO memory`: it returns `used_memory`, `maxmemory` and `maxmemory_policy`. `CONFIG GET maxmemory-policy` returns the policy too, but some managed providers block `CONFIG GET`. On Pro, the **Current state** card of **Cache Size Simulator** shows **maxmemory** and **Eviction policy**. Worry when used memory is near `maxmemory`, or `maxmemory` is 0. `noeviction` suits job queues and locks: at the limit, writes fail loudly instead of keys disappearing without notice. An eviction policy such as `allkeys-lru` suits a cache, where dropping old keys at the limit is the intended behaviour.
3. **Slow Log.** *Which commands take longest?* Normal is a few entries from commands you recognise. Worry about `KEYS`, large range reads, or a new pattern that appears at the top. On Valkey 8.1 and later, the same page shows COMMANDLOG with large requests and replies.
4. **Latency.** *Are there latency spikes, and from what?* The server records latency events only when its `latency-monitor-threshold` is above 0. Set it with `CONFIG SET latency-monitor-threshold 100` (milliseconds), and in the server's config file so it survives a restart. On a managed service, check whether the provider lets you change it. Worry about spikes that repeat at the same time of day.
5. **Clients.** *Who is connected?* Normal is a stable count per application. Worry about a count that only grows, many idle connections, or a count near `maxclients`.
6. **Audit Trail.** *Is anyone failing to log in or being denied commands?* Normal is empty or rare. Worry about repeated authentication failures from one address.
7. **Anomaly Detection** (Pro). *Is anything unusual for this server?* It needs some time to learn a baseline first. Worry about events marked critical, and events that repeat.

The [read-only monitoring user](minimum-acl.md#read-only-monitoring-user) covers every step above. These need an [add-on](minimum-acl.md#optional-add-ons):

| Page or feature | Add-on |
| --------------- | ------ |
| Key Analytics (Pro) | [Key sampling](minimum-acl.md#key-sampling) |
| Cache Size Simulator's key sampling (Pro) | [Key sampling](minimum-acl.md#key-sampling) |
| MONITOR sessions | [Session capture](minimum-acl.md#session-capture) |
| Session Explorer | [Session explorer](minimum-acl.md#session-explorer) |
| Vector Search | [Vector search](minimum-acl.md#vector-search) |
| ACL drift detection (Pro), `config.changed` and `acl.modified` alerts (Enterprise) | [ACL auditing](minimum-acl.md#acl-auditing) |

## Hook up the rest

**Prometheus.** Scrape `/api/prometheus/metrics`. Set `PROMETHEUS_METRICS_TOKEN` and send it as a bearer token, so the endpoint is not open. See [Prometheus Integration](prometheus-integration.md#scrape-config).

**Grafana.** Ready-made dashboards cover instance vitals, query patterns, cluster slots, anomalies and more. Import them from the [observability pack](https://github.com/BetterDB-inc/monitor/blob/master/deploy/observability/README.md). See also [Grafana dashboard pack](prometheus-integration.md#grafana-dashboard-pack).

**OpenTelemetry.** Set `OTEL_EXPORTER_OTLP_ENDPOINT` to your collector. BetterDB then pushes its metrics, and some events as OTLP logs: instance down and up, cluster failovers, anomalies and CVE findings among them. `memory.critical`, `connection.critical`, `replication.lag` and `slowlog.threshold` are sent only as webhooks. See [OpenTelemetry](opentelemetry.md#metrics-export).

## Letting BetterDB fix things

The **Actions** page (Pro) lists changes BetterDB proposes. By default nothing runs: each kind of action starts in **Recommend**, where proposals show their exact commands and approving them is refused, and slot moves start in **Observe**. Leave it that way at first, read what it proposes, and change a kind's mode on the **Settings** tab of the Actions page only when you trust it. Slot moves are changed on the **Cluster** page instead.

Fixes run as the same database user that monitoring uses. With the read-only monitoring user, BetterDB monitors the server, but every fix it would run is refused. Each kind of action has its own ACL add-on in [Minimum ACL](minimum-acl.md#optional-add-ons), and some also need an install flag. See [Requirements](actions.md#requirements).

On Auto, BetterDB runs some kinds without an approval; it needs an Enterprise license and `BETTERDB_ACTIONS_AUTO=true`, and is off by default (see [Auto for actions](actions.md#auto-for-actions)).
