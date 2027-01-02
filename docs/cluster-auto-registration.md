---
title: Cluster Auto-Registration
nav_order: 3.6
---

# Cluster Node Auto-Registration

A cluster connection ("seed") can opt in to automatically registering every
node that `CLUSTER NODES` reports — primaries and replicas alike — as its own
connection ("child"). Each child is named `<seed name> · host:port`, and the
set is kept in sync with the live cluster every 30 seconds: nodes that join
are added, nodes that leave are retired.

Each seed's sync has a 30 second budget and connects up to four new nodes at a
time, so one seed with many unreachable nodes neither delays other seeds nor
holds its own lock for long. Nodes not reached within the budget are picked up
on the next sync. This applies to Sentinel seeds as well.

## Turning it on

Auto-registration is controlled by the `CLUSTER_AUTO_REGISTER_NODES`
environment variable (boolean, default `false`), and can be overridden per
connection.

The per-connection toggle appears in two places once a connection is
recognized as a cluster:

- **Manage Connections** — the list shows the toggle for every cluster seed.
  When left unset it reads **"(default)"**, meaning the connection follows
  the `CLUSTER_AUTO_REGISTER_NODES` env var rather than an explicit choice.
- **Add Connection** — after a successful connection test reports cluster
  mode, the toggle appears in the dialog so you can opt in before saving.

### Managed cluster-mode caches (AWS ElastiCache)

Turn auto-registration on for a cluster mode enabled ElastiCache cache. Its
Configuration endpoint resolves to any one node, which can be a replica, and
without auto-registration the Dashboard, the client pages and the per-node
anomaly baselines describe that one node. Key Analytics scans every primary it
can reach either way. See [AWS ElastiCache](providers/aws-elasticache#known-limitations).

## Credentials and addressing

Child connections reuse the seed's TLS settings and, by default, its username
and password. There is nothing to configure per node. They connect to the
address the cluster itself announces in `CLUSTER NODES`, used as-is.

For the connection set by `DB_HOST`, `DB_NODE_USERNAME` and `DB_NODE_PASSWORD`
give the children, and the nodes added with **Connect to this node**,
credentials of their own; a value left unset falls back to
`DB_USERNAME` or `DB_PASSWORD`. The per-node reads the seed connection makes
itself still use `DB_USERNAME` and `DB_PASSWORD`. A cluster added in the UI has
no such setting, and its children always use the seed's credentials. See
[Configuration](configuration.md).

If the cluster is behind NAT or Docker port mapping and the announced
addresses aren't reachable from the monitor, the affected children will show
as disconnected. Configure `cluster-announce-ip` and `cluster-announce-port`
on the cluster nodes so they announce addresses the monitor can actually
reach.

### Seeds that resolve to several nodes

A seed host can be a DNS name that resolves to several cluster nodes, such as
the headless Service a Kubernetes operator creates for a cluster. The seed then
connects to whichever node the name resolves to, and to a different one after a
reconnect. The seed is an alias when those addresses match more than one node
in `CLUSTER NODES`, and every node is then registered as a child, including the
node that answered the sync, so the children stay stable across syncs. Several
addresses for one dual-stack node are not an alias: when only the node that
answered matches, the seed stays that one node. A seed changes between an alias
and a single node only when two syncs in a row agree, so one stale answer
cannot register a single node twice, and a rollout that leaves one pod behind
the name for a sync does not retire the node that answered.

When no node announces the seed's address, as with a ClusterIP Service, a load
balancer VIP, NAT or a port mapping, the address alone cannot tell, so the
monitor watches which node answers each sync. A VIP lands on an arbitrary node,
so a node that answered before soon answers again after another one did, or
three different nodes answer; the seed then fronts several nodes and every node
is registered. One node behind NAT keeps answering as itself, and after a
failover or replacement as the new node: once that node has answered three
syncs in a row, it is the seed's node, and the nodes before it no longer count,
so a later failback is treated as another move. Membership is left as it is
while that is still unclear, which lasts at most a few syncs. A failback (one
node, another, then the first again) can look like several nodes before the
first one has answered three syncs in a row. Once it has, the seed is that one
node again, so it is not registered as its own child. A seed treated as
fronting several nodes for any other reason, such as two quick replacements,
goes back to one node only after ten syncs in a row are answered by the same
node, because a VIP can land on one node a few syncs in a row.

Slow log and command log entries collected through such a seed are stored
against the node that served them, not the seed's hostname, so history stays
complete and attributable when the seed moves between nodes.

The node is identified by its `run_id` from `INFO server`, which stays the
same whatever address reaches it. When `INFO` is refused (an ACL or a blocked
command), entries are stored against the serving address instead, also for a
connection that reported a `run_id` before. Behind a shared proxy or VIP that
address is the same for every node, so their log IDs can overlap and a move of
the seed can skip entries that belong to the node now answering. Allow `INFO`
so each node is attributed by its `run_id`. A poll in which `INFO` fails for
any other reason, such as a timeout, is skipped. The next poll does not always
get those entries back: each poll fetches at most 128 entries per log type, and
it may reach a different node. They are stored only if a later poll reaches the
same node while the entries are still among the 128 most recent in its log.
If a connection's entries were stored under the address and `INFO` later starts
working, the entries still in a server's log (at most 128 per log type) are
stored once more under that server's `run_id`, so history can show those
entries twice. This happens once for each server whose entries were stored
under the address, so a seed that moved between nodes while `INFO` was refused
can repeat it for several of them.

### TLS certificates

`CLUSTER NODES` always reports nodes by IP address. When a node also
announces a hostname (`cluster-announce-hostname`), its child connection
still dials the IP but accepts a certificate issued for either that hostname
or the IP, so certificates issued for hostnames only work without extra
configuration. If a node starts announcing a hostname later, or changes it,
the child picks it up on the next sync and reconnects.

This applies to auto-registered children only. An adopted connection keeps
verifying against the host it was created with.

A node that announces no hostname is verified against its IP, which only
succeeds when the certificate lists that IP as a subject alternative name.
Clusters whose certificates cover hostnames only and whose nodes announce no
hostname are not supported: the children register but stay disconnected, and
the monitor log names the setting to change. Set `cluster-announce-hostname`
on each node to fix it.

Seeds connected over an SSH tunnel are not supported for auto-registration;
only the direct connection to the seed is tunnelled, so discovered peer
addresses can't be reached through it.

## Existing connections

If a connection already exists at a discovered node's address, it is
adopted rather than duplicated: it keeps its existing name and credentials,
gains an **ADOPTED** badge, and is never deleted by this feature — only
detached if the seed itself is later removed.

A connection is only left alone when it is a seed in its own right: its
auto-register toggle is explicitly on, or it already has child connections.
A connection that merely inherits `CLUSTER_AUTO_REGISTER_NODES=true` is
adopted by the first seed that discovers it.

## Connecting a single node

With auto-registration off, the other nodes of a cluster have no connection
of their own. The Nodes tab of the Cluster page marks each of them **Not
collected**, and so does every alert and incident entry that names one.
The address on an alert opens that node's row on the Nodes tab. Open the row
and click **Connect to this node** to add a connection for that one node.

- The new connection reuses the TLS settings of the cluster connection, and
  logs in like an auto-registered node: with `DB_NODE_USERNAME` and
  `DB_NODE_PASSWORD` when the cluster connection is the one set by `DB_HOST`
  and they are set, and with the cluster connection's credentials otherwise.
  Nothing has to be typed.
- The address comes from the cluster view, and the node is dialed before
  anything is saved. When it cannot be reached nothing is saved, and the row
  shows the reason with the address that was tried.
- It is a normal connection, not an auto-registered child. A sync does not
  retire it while auto-registration is off, and it does not register the
  rest of the cluster. If auto-registration is turned on later, the
  connection is adopted rather than duplicated. That also holds for a node
  that was auto-registered before auto-registration was turned off: the
  connection you added is adopted, and the retired child of that node stays
  retired.
- One node per click. Every node you connect is polled on its own, and the
  load that adds grows with the size of the cluster.
- There is no button when the cluster is read through an agent or OTLP push,
  because the monitor does not dial the nodes of such a cluster itself. A
  user who cannot add connections does not get the button either.

Limits:

- The node is dialed at the IP address the cluster announces. On a cluster
  whose certificates only cover hostnames the connect fails with a
  certificate error. Use auto-registration there (see
  [TLS certificates](#tls-certificates)).
- An SSH tunnel of the cluster connection is not used, so a node that can
  only be reached through the tunnel cannot be connected.
- When the secrets of the cluster connection are kept in memory only, the
  new connection is kept in memory only too and is gone after a restart.

The same action over the API:

```
POST /api/connections/:id/nodes/:nodeId/connect
```

`:id` is the cluster connection or any connection that belongs to the
cluster, `:nodeId` the node id from `CLUSTER NODES`. The response is
`{ "id": "<connection id>", "created": true }`. `created` is `false` when a
connection of this cluster already reads the node; its id is returned and
nothing is added. The call is written to the activity log as
`connection.connect_node`.

| Status | When |
|--------|------|
| 400 | The cluster is read through an agent or OTLP push, the cluster view could not be read, or the node could not be reached. The message names the address that was tried |
| 404 | The connection does not exist, or the node is not in its cluster view. The view is cached for up to 30 seconds, so a node that has just joined may not be in it yet |
| 409 | A connection that reads another node, of this cluster or of another one, already points at the address of the node |

## Nodes leaving and rejoining

When a node drops out of the cluster, its child connection is retired: it
stops being polled, is shown greyed out with a "left cluster" label, and is
never deleted outright. If the same address rejoins the cluster later, the
connection is reactivated with its history intact.

To avoid mass false retirements from a flaky read, if more than half of a
seed's active auto-registered nodes would be retired at once, retirement is
held for one extra sync and only applied if the same set is still missing.

Retired nodes are permanently removed once they fall outside the
configured data-retention window. If no retention window is set, retired
nodes are kept forever until deleted by hand.

## Deleting

Deleting a seed connection deletes all of its auto-registered nodes and
detaches any adopted connections, leaving them as standalone connections.
Deleting an individual auto-registered node removes it, but it comes back
on the next sync unless the seed's auto-register toggle is turned off.

## What stays on the seed

Cluster, Key Analytics and Migration continue to operate against the seed
connection only — they are not duplicated per node. Child connections show
a "View cluster → &lt;seed&gt;" link back to the seed instead.

Key Analytics on the seed covers the whole cluster: each collection scans
the seed node and every connected child that is currently a primary, and
stores one merged result under the seed. Replicas are not scanned, and no
child is scanned on its own. The sample size applies per primary. Without
auto-registration the cluster connection opens a short-lived connection of
its own to every primary that serves slots, with its own credentials and TLS
settings, and scans those; a primary it cannot reach is left out of the
totals and counted in the monitor log. If it reaches none of the first four
primaries or every scan fails, or it is connected through an SSH tunnel or a
proxy, it scans the node it is connected to.
`KEY_ANALYTICS_WHOLE_CLUSTER=false` turns this off.

The AI cache and agent memory panels are on the seed too. The registry
(`__betterdb:caches`), each instance's heartbeat and its stats keys hash to
different slots, so they live on different primaries: the seed reads each
key on the primary that owns its slot, follows `MOVED`, and during a slot
move answers `ASK` with `ASKING` on the target. The instances and their
history are stored once, under the seed. A connection the seed registered
or adopted lists no AI instances and takes no samples, and its panel names
the seed that shows them; history it stored before this stays under it and
is not moved to the seed. While the seed is not connected, each of these
connections reads for itself, and the samples taken then are stored under
the connection that took them. A retired adopted connection also reads for
itself.

When the registry cannot be read, for example because the primary that owns
it is down, the AI Cache & Memory page says so and why. It is not shown as a
connection with no instances. `GET /api/ai/instances` gives the reason in
`unread`.

This does not need auto-registration: a cluster connection opens its own
connections to the other primaries, with its own credentials. With
auto-registration off, several connections to one cluster have no seed
among them, so each reads the whole cluster and each stores the samples. A
cluster reached through an agent cannot open connections to the other
primaries and reads only the keys on the node the agent is attached to.

When the registry sits on a node the connection cannot reach, or that
denies the read, the API log names the node and the reason, since that is
not the same as no instance being registered. It says so once for each
reason, and again only after the registry has been read in between.

An instance's heartbeat is treated the same way. When it cannot be read,
the instance is shown as unknown rather than stale, with the reason. That
happens when the primary that owns it is down or does not answer in time,
when the read is denied, when the node answers with an error such as
`LOADING` or `CLUSTERDOWN`, and when the heartbeat is on a node the
connection cannot reach at all: through an agent, a heartbeat on another
node is always unknown. Stale means the heartbeat was read and has expired.
The API log names each heartbeat and the reason once for each kind of
failure on another node (one that cannot be reached or does not answer in
time, or that denies the read) and once for each other error message (an
error reply, a failure on the connection's own node), and again only after
that connection has read the heartbeat in between. Each connection logs
for itself, so a member that takes over from its seed logs what it cannot
read even if the seed logged it before. Heartbeats on
nodes the connection cannot read at all, as through an agent, are logged
once for all of them.

For a heartbeat that cannot be read, the page also shows when it was last
seen. The monitor keeps that in memory for each registry it reads, by
connection, so it survives a reconnect. A member reading the same database
as its seed shares what the seed saw, so it also survives the member
reading while its seed is not connected. That is the database each
connection selected, which is 0 where the cluster refused the one
configured; a connection auto-registration adds is always in database 0. It
is gone after the monitor restarts, after it read the heartbeat as expired,
once the instance leaves the registry, when the connection becomes a
member sharing its seed's, and once the monitor sees that the connection
whose registry it is was removed. An agent connection whose agent
reconnects within one poll keeps it.

In `GET /api/ai/instances`, `heartbeat` is `alive`, `expired` or `unknown`.
For `unknown`, `heartbeatUnread` gives the reason and `lastSeenHeartbeat`
the last heartbeat seen, if any. `lastHeartbeat` is set only for `alive`.
`alive` is true only for `alive`, so a false `alive` alone does not mean
the heartbeat expired.

The MCP `cache_list` tool lists such a cache as `unknown` rather than
`stale`, and a cache whose stats cannot be read with the reason instead of
its hit rate and ops. It still fails when the registry itself cannot be
read, and on an agent connection, which it does not support.

Cache proposals, the MCP cache and memory tools and trace correlation also
read each key on the primary that owns its slot. The other primaries are
read in the database of the connection reading: when that is not database
0, each read there runs as `MULTI`, `SELECT`, the read, `SELECT 0`, `EXEC`,
so the shared connection is back in database 0 whatever the read answers.
Through an agent, cache proposals and the MCP cache and memory tools do not
work, and trace correlation reads only the node the agent is attached to.

Approving a cache or memory proposal writes the same way: each key is
changed on the primary that owns it, and a `DEL` of keys in several slots
is sent as one `DEL` for each slot. An invalidation that removes entries
from every primary (a tool's entries, a key prefix, a session, the entries
or memories a search finds) first checks that every primary answers. One
that goes by a search (a semantic cache's entries, memories by scope) also
checks on Valkey that the search coordinator is on and reaches every node. valkey-search 1.0, as in
the Valkey 8.1 and 9.0 bundles, does not say, so there it is always refused;
that version has no search by filter alone, so it could not run it either. When a check fails, the proposal fails with the reason and nothing is
deleted. When a delete fails part-way, the failure says how many keys
were already deleted. When slots changed owner while a tool's entries, a key
prefix or a session were cleared, the result says that some keys may remain.

On Valkey a search index is in parts, one on each primary for the keys in
its slots, so an instance's item count and index size are the sum of
`FT.INFO` over the primaries that have the index, and none is shown when a
primary could not be read. Without the search module's coordinator
(`--use-coordinator`) an index exists only on the nodes it was created on,
and a search (the memory tools' list and recall) answers for the seed's own
node alone. On Redis any node answers `FT.INFO` for the cluster, so it is
read once.

## See also

[Sentinel Node Auto-Registration](sentinel-auto-registration.md) covers
the equivalent feature for Sentinel-monitored primaries and replicas.
