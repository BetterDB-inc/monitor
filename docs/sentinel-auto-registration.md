---
title: Sentinel Auto-Registration
nav_order: 3.65
---

# Sentinel Node Auto-Registration

A Sentinel connection ("seed") can opt in to automatically registering the
data nodes it monitors — the primary and every replica of each master
group — as its own connections ("children"). Each child is named
`<seed name> · host:port`, and the set is kept in sync with Sentinel's own
view every 30 seconds: nodes that join a group are added, nodes that leave
are retired.

Only the monitored primaries and replicas are registered. Peer Sentinels
(the other instances in the quorum) are never registered as connections —
they exist to coordinate failover, not to be monitored themselves.

## Turning it on

Auto-registration is controlled by the `SENTINEL_AUTO_REGISTER_NODES`
environment variable (boolean, default `false`), and can be overridden per
connection — this is a separate flag from `CLUSTER_AUTO_REGISTER_NODES`;
turning on cluster auto-registration does not affect Sentinel seeds.

The per-connection toggle appears in the same two places as the cluster
one, once a connection is recognized as a Sentinel:

- **Manage Connections** — the list shows the toggle for every Sentinel
  seed. When left unset it reads **"(default)"**, meaning the connection
  follows the `SENTINEL_AUTO_REGISTER_NODES` env var rather than an
  explicit choice.
- **Add Connection** — after a successful connection test reports Sentinel
  mode, the toggle appears in the dialog so you can opt in before saving.

## Data node credentials

Sentinel itself is typically unauthenticated or uses different credentials
than the data nodes it monitors, so a seed can carry separate data node
credentials for the discovered primaries and replicas.

The **Add Connection** dialog shows a **Data node credentials** section
(node username / node password) once a test confirms Sentinel mode. Each
field falls back independently: a child uses the node username if set,
otherwise the seed's username, and likewise for the password. Set both
node fields when the data nodes use a different user than Sentinel. They are
only sent when the tested connection is actually a Sentinel — changing the
host afterwards and re-testing against a non-Sentinel target clears them
before the connection is saved.

For the connection configured from the environment (`DB_HOST` pointing at a
Sentinel), set `DB_NODE_USERNAME` and `DB_NODE_PASSWORD` instead. They follow
the same rules, with one difference: an unset `DB_NODE_USERNAME` falls back to
`DB_USERNAME`, but node fan-out never sends `DB_PASSWORD`, the Sentinel's own
password, to the data nodes. An empty `DB_NODE_USERNAME` means no username.
Changing them takes effect
on the next restart, for the seed and the nodes it registered.

Leaving the node username blank means "inherit the seed username". To
connect to the data nodes without a username (the `default` user, password
only) while Sentinel itself uses a username, tick **Connect to data nodes
without a username**; the API receives `nodeUsername: ""`, which is stored
as an explicit empty value and is not replaced by the seed username. Over the
API, omit `nodeUsername` to inherit the seed username and send `""` for no
username.

## Metrics

Sentinel connections themselves are not polled for INFO-derived series, so
they do not appear in `/api/prometheus/metrics` or in the other keyspace and
INFO pollers. The auto-registered data nodes are ordinary connections and are
exported like any other. See [Prometheus metrics](prometheus-metrics.md).

## Failover behaviour

When Sentinel promotes a replica, the next sync (at most 30 seconds later)
detects the new primary and flips the affected connections' roles in
place — the connection ids, names and history are kept; nothing is deleted
and re-created. A primary change is logged as:

```
Sentinel group <group> primary changed <old host:port> → <new host:port>
```

Failover webhooks are unaffected by this feature: they still fire from the
existing failover-detection path, independent of whether auto-registration
is turned on.

## Key Analytics

Key Analytics runs on each group's primary and is opened from that primary's
connection; replicas hold the same keys and are not scanned. After a
failover, collection moves to the new primary's connection, so its history
starts there while the old primary's history stays under its own connection
until it ages out.

## One Sentinel per quorum

If more than one Sentinel seed monitors the same group, only the first one
to claim a given primary or replica address registers it. The others log
that the address was skipped as already claimed, and do not duplicate or
fight over the connection.

## Reachability

Auto-registered children connect to the address Sentinel itself reports
for each node (`SENTINEL MASTERS` / `SENTINEL REPLICAS`), used as-is. If
Sentinel is behind NAT, Docker, or reports container-internal addresses,
configure `sentinel announce-ip` on the Sentinel instances and
`replica-announce-ip` (and, for the primary, an equivalent announce
setting) on the data nodes so they announce addresses the monitor can
actually reach. Until then, the affected children will register correctly
but show as disconnected.

## Limits

- Over TLS, a child is verified against the address Sentinel reports for
  it. Sentinel reports IPs by default, so certificates issued for hostnames
  only fail verification and the children stay disconnected. Have Sentinel
  report hostnames instead (`sentinel resolve-hostnames yes` and
  `sentinel announce-hostnames yes`, with `replica-announce-ip` set to a
  hostname on the data nodes), or use certificates that list the node IPs.

- Sentinel seeds connected over an SSH tunnel are not supported for
  auto-registration, for the same reason as cluster seeds: only the direct
  connection to the seed is tunnelled, so discovered node addresses can't
  be reached through it.
- Credentials are per-seed, not per-group: all data nodes discovered
  through one Sentinel seed share the same node username and password.
  If different master groups behind the same Sentinel use different
  credentials, register them as separate seeds.

## See also

[Cluster Node Auto-Registration](cluster-auto-registration.md) covers the
equivalent feature for Redis/Valkey Cluster, including adoption of
existing connections, retirement/rejoin behaviour, and deletion semantics
— all of which apply the same way to Sentinel-discovered nodes.
