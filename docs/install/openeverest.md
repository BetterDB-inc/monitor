---
title: OpenEverest (plugin)
parent: Install
nav_order: 5
permalink: /install/openeverest/
---

# BetterDB plugin for OpenEverest

[OpenEverest](https://openeverest.io) runs databases on Kubernetes through providers. The
BetterDB plugin adds a **BetterDB** tab to every Valkey instance (`provider-valkey`); enabling it
there starts an in-cluster agent that connects to each node of the instance and streams to
BetterDB Cloud or a self-hosted BetterDB Monitor. Nothing is exposed inbound and no pod is
restarted.

The plugin ships as one Helm chart, `betterdb-openeverest`, installed next to OpenEverest.

## What you need

- OpenEverest `2.0.0-alpha.1` or later, with `provider-valkey` installed.
- Somewhere to stream to:
  - **BetterDB Cloud**: a workspace. The agent URL is `wss://<workspace>.app.betterdb.com/agent/ws`.
  - **Self-hosted**: a BetterDB Monitor **0.57.0 or later** the cluster can reach over `wss://`
    ([Docker](docker.md) or the [`betterdb-monitor` chart](kubernetes.md)); older Monitors do not
    understand multi-node agents and never acknowledge a node, so the tab reports every node as
    "BetterDB did not acknowledge this node" while it keeps reconnecting. The agent URL is
    `wss://<monitor-host>/api/agent/ws`; for a Monitor in the same cluster the Service works
    too, e.g. `ws://betterdb-monitor.betterdb.svc:3001/api/agent/ws`. The memory limit the plugin
    reads from each node's pod (see [Permissions](#permissions)) is used by a Monitor release
    after 0.62.0; an older one ignores it and judges memory against the host's RAM.
- An **agent token**. In BetterDB, open Connections → Via Agent → **OpenEverest**: it issues the
  token and prints the `helm install` command below with the agent URL filled in.

## Install

```bash
helm install betterdb-openeverest oci://ghcr.io/betterdb-inc/charts/betterdb-openeverest \
  --namespace everest-system \
  --set betterdb.url=wss://<workspace>.app.betterdb.com/agent/ws \
  --set betterdb.token=<agent token>
```

The URL and token come from Helm values, or from `betterdb.existingSecret` (a Secret with keys
`url` and `token`, and optionally `dashboardUrl`) for anything that rotates; a change to the Secret
is picked up without a restart. OpenEverest's **Settings → BetterDB** panel shows them read-only and has no way to change
them: the backend is a plain ClusterIP Service, so no request can repoint where the agents stream
to, whatever headers it carries. The chart's NetworkPolicy (`networkPolicy.enabled`, on by
default) additionally admits only everest-server pods to the backend; it needs a CNI that enforces
NetworkPolicy, which kind's default CNI does not.

Then reload the OpenEverest UI, open a Valkey instance and pick the **BetterDB** tab:

| State | Meaning |
|---|---|
| Off | Not enabled for this instance. |
| Connecting | Enabled; waiting for connection details, or dialling the nodes. |
| Monitoring | Every node streams to BetterDB. The tab lists the nodes with their connection state. |
| Error | Something is wrong: BetterDB not configured, the Secret unreadable, nodes unreachable. The message says which. |

**Open in BetterDB** links to the BetterDB the plugin streams to. Each node appears there as its
own connection, named `<namespace>/<instance>/<pod>`.

### Dashboard URL

By default **Open in BetterDB** is derived from the agent URL: same host, `ws` → `http` and
`wss` → `https`. That fits BetterDB Cloud, but not an agent URL browsers cannot open, such as the
in-cluster `ws://betterdb-monitor.betterdb.svc:3001/api/agent/ws` (the link would become
`http://betterdb-monitor.betterdb.svc:3001/`), a private ingress or a split-horizon name. Set the
address people use instead:

```bash
helm upgrade betterdb-openeverest oci://ghcr.io/betterdb-inc/charts/betterdb-openeverest \
  --namespace everest-system --reuse-values \
  --set betterdb.dashboardUrl=https://monitor.example.com
```

With `betterdb.existingSecret`, add the key `dashboardUrl` to that Secret instead; the chart
refuses to install with both `betterdb.existingSecret` and `betterdb.dashboardUrl` set. Only `http://` and
`https://` URLs without a user name or password are used; any other value is ignored with a line in the plugin log, and the derived
URL stays. **Settings → BetterDB** says which applies: set in settings, derived from the agent URL,
or a configured value ignored. Changing only the dashboard URL updates the button without
reconnecting the agents.

Without a settings Secret the plugin reads `BETTERDB_CLOUD_URL` and `BETTERDB_TOKEN` from its
environment (set through `extraEnv`); `BETTERDB_DASHBOARD_URL` sets the dashboard URL there, checked
the same way. A Secret without a `dashboardUrl` key keeps the environment's, and a Secret that
only adds `dashboardUrl` to the environment's URL and token does not reconnect the agents.

### Self-hosted BetterDB behind a private CA

If your Monitor's certificate is signed by a private CA, give the agent the CA bundle:

```bash
helm install betterdb-openeverest oci://ghcr.io/betterdb-inc/charts/betterdb-openeverest \
  --namespace everest-system \
  --set betterdb.url=wss://monitor.internal.example/api/agent/ws \
  --set betterdb.token=<agent token> \
  --set-file betterdb.ca=./internal-ca.pem
```

The bundle goes into its own Secret (so it combines with `betterdb.existingSecret`), is mounted
into the pod and passed as `BETTERDB_CA_FILE`; the agent trusts it in addition to the public
roots. `betterdb.existingCaSecret.name` (key `ca.crt` by default) uses a Secret you already have,
and `betterdb.caFile` points at a bundle you mount yourself through `extraVolumes`.

The Monitor's ingress must pass WebSocket upgrades on `/api/agent/ws`; see the
[Kubernetes guide](kubernetes.md).

### Limiting what the plugin can read

By default the plugin's ServiceAccount may read Instances, Secrets and pods cluster-wide (the same
model as OpenEverest's user-management plugin). To narrow it:

```bash
--set 'watchNamespaces={databases,staging}'
```

This replaces the cluster-wide ClusterRole with a Role in each listed namespace; instances
elsewhere cannot be enabled.

Pods are read only for their memory limit (see [Permissions](#permissions)). A pod's spec can hold
values you may not want read, such as inline environment variables, so the read can be turned off:

```bash
--set rbac.readPods=false
```

The rule is left out, the plugin does not ask the Kubernetes API for pods, and the nodes are still
monitored, without a memory limit. Only `false` turns it off: an upgrade from chart 0.2.0 with
`--reuse-values`, whose values have no `rbac.readPods`, grants the rule and reads the pods. With
`rbac.create=false` and RBAC of your own that leaves pods out, the plugin logs the refusal once
per instance and asks again every 15 minutes.

## Permissions

Two kinds of permission are involved.

**The user who presses Enable** needs OpenEverest's `read-connection` permission on the instance.
The plugin checks it by calling `GET /v1/clusters/{cluster}/namespaces/{ns}/instances/{name}/connection`
with the user's own session token, exactly as OpenEverest's other credential-using plugins do.
A 403 refuses the request; the token is used for that one call and never stored. Disabling uses
the same check. OpenEverest itself requires a valid session and the `use` permission on the
plugin for every POST/PUT reaching the backend.

**The plugin's ServiceAccount** gets, from the chart:

| Scope | Resource | Verbs | Why |
|---|---|---|---|
| cluster-wide or `watchNamespaces` | `instances.core.openeverest.io` | get, list, watch | Follow `status.connectionSecretRef`; drop instances that are deleted. |
| cluster-wide or `watchNamespaces` | `secrets` | get, list, watch | Read each enabled instance's connection Secret and re-read it on rotation. |
| cluster-wide or `watchNamespaces` | `pods` | list | Read the memory limit of each Valkey node's pod (the limit of the container that serves the node's port, or the pod's own) and send it to BetterDB with the node. Valkey reports the host's RAM as `total_system_memory`, not its container's limit. Only namespaces with an enabled instance are listed, once per rediscovery whatever the number of instances in them, and again when a node is new or has moved; off with `rbac.readPods=false`. |
| cluster-wide | `namespaces` (`kube-system` only) | get | Take the namespace UID as a stable cluster id. |
| plugin namespace | its targets ConfigMap | get, list, watch, update, patch (+ create, which cannot be scoped by name) | Remember which instances are enabled. |
| plugin namespace | its settings Secret | get, list, watch | Read the BetterDB URL and token. Helm writes this Secret (`betterdb.url`/`betterdb.token`, or your own `betterdb.existingSecret`); the plugin never does. |
| plugin namespace | its fingerprint Secret (`<release>-fingerprint`) | get | Read the random key that tags redacted secrets. Helm generates it (or you bring `betterdb.existingFingerprintSecret`); the plugin never writes it. |

It is never granted `create` on secrets: with the Secret read it already has, that would let it
mint a token for any ServiceAccount in its namespace.

It has **no write access to any database CR**. Instances are never modified and no pod is
restarted.

## Credentials and read-only mode

provider-valkey publishes the `default` admin user in the instance's connection Secret
(`<instance>-conn`: host, port, username, password, and with TLS on `ssl=true`, `ca.crt`, and
`tls.crt`/`tls.key` when client certificates are accepted). That is what the agent uses today;
provider-valkey has no monitor user yet.

Because of that, these connections run **read-only**. The agent asks for it in its hello and the
BetterDB server enforces it: `CLIENT KILL`, `CONFIG SET`, `SLOWLOG RESET`, `COMMANDLOG RESET`,
`LATENCY RESET`, `ACL LOG RESET` and every write are refused before they reach the agent, in the
UI and in the CLI. Everything BetterDB reads (INFO, slow and command logs, clients, ACL log,
cluster topology, memory, keyspace sampling) works as usual.

The agent connects to each node at the endpoint the node announces in `CLUSTER SHARDS`: its
hostname with provider-valkey 0.2.0, or its IP when it announces none. When `CLUSTER SHARDS` fails
and the agent falls back to `CLUSTER NODES`, it dials the IP and port from that reply, also for a
node that announces a hostname. TLS is verified against the
Secret's CA, chain only. The name is not compared, so a node dialled at an address that is not in
the server certificate's names still verifies. It re-reads the Secret when it changes,
so a password rotation reconnects on its own.

## How the agent finds the nodes

provider-valkey always runs Valkey in cluster mode. The agent asks the instance's Service for
`CLUSTER SHARDS` (or `CLUSTER NODES`), opens one connection per node and follows no redirects, so
each node is monitored as itself. Discovery runs again every minute to follow scaling and
failover. In BetterDB every node keeps a stable identity (cluster, namespace, instance, node id,
scoped by the agent token's name), so history survives agent restarts and fail-overs. To rotate
the token without losing history, create the new token under the same name; a token with a
different name gets its own set of connections and cannot take over another's.

The Monitor groups these connections by instance in the connection switcher, Manage Connections
and the Fleet page: one `namespace/instance` group per instance (with the cluster name when
connections from more than one cluster are listed), each node under it by pod name with its
primary or replica role. After a failover the roles follow on the next discovery, when the agent
reconnects the nodes whose role changed. Searching by the full `namespace/instance/pod` name
still finds a node inside a collapsed group.

## Troubleshooting

```bash
kubectl logs -n everest-system deploy/betterdb-openeverest -f
```

- *"enabling BetterDB needs the read-connection permission"*: ask an OpenEverest admin for
  `read-connection` on the instance (or namespace).
- *"BetterDB is not configured"*: set `betterdb.url` and `betterdb.token` on the release
  (`helm upgrade betterdb-openeverest … --reuse-values --set betterdb.url=… --set betterdb.token=…`),
  or point `betterdb.existingSecret` at a Secret with keys `url` and `token`.
- *"instance ... is not visible to the plugin"*: the instance is outside `watchNamespaces`, or in
  another OpenEverest cluster than the one the plugin runs in (`openeverest.clusterName`).
- *Connecting* for long: the instance has not published `status.connectionSecretRef` yet, or the
  pods are not reachable from the plugin namespace (network policies).
- *WS closed: 4003*: another agent streams the same node with the same token; keep
  `replicaCount: 1`.

## Not yet

- Views of an instance as a whole (one Cluster page or anomaly view per instance): each node
  still opens its own pages.
- A monitoring `integration` listing (OpenEverest's native Monitoring step) follows once
  provider-valkey publishes connection sources and a monitor credential.
