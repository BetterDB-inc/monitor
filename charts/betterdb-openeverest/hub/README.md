# BetterDB

Monitoring for **Valkey** instances in [BetterDB](https://betterdb.com) Cloud or a self-hosted BetterDB Monitor: metrics history, slow commands and COMMANDLOG, clients, ACL log, cluster topology and keyspace analytics, with anomaly detection and alerting on top.

The plugin adds a **BetterDB** tab to every Valkey instance (`provider-valkey`). Enabling it there starts an in-cluster agent that connects to every node of the instance and streams to the BetterDB configured on the Helm release (`betterdb.url` and `betterdb.token`, or `betterdb.existingSecret`). Nothing is exposed inbound: the agent dials out over `wss`.

## What you need

- OpenEverest 2.0.0-alpha.1 or later with `provider-valkey`.
- A BetterDB Cloud workspace, or a self-hosted BetterDB Monitor **0.57.0 or later** (Docker, or the `betterdb-monitor` Helm chart) reachable from the cluster over `wss://`.
- An agent token from BetterDB (Connections → Via Agent). On BetterDB 0.60.0 or later, the **OpenEverest** tab there issues the token and prints the `helm install` command for you.

## Permissions

- **To enable monitoring on an instance** a user needs the `read-connection` permission on it. The plugin checks this by calling OpenEverest's `/connection` endpoint with the user's own session token; a 403 refuses the request.
- **The plugin's ServiceAccount** reads `instances.core.openeverest.io` and the connection Secrets they point at (`get`, `list`, `watch`), cluster-wide by default or limited by the `watchNamespaces` value. From chart 0.3.0 it also lists the pods there (`list`), to send BetterDB the memory limit of each Valkey node's pod, which Valkey does not report itself; `--set rbac.readPods=false` turns that off, and the nodes are then monitored without a limit. It writes only its own ConfigMap in its namespace, never creates or writes a Secret, and never modifies a database CR.

## Credentials and read-only mode

provider-valkey publishes the `default` admin user in the connection Secret, and that is what the agent uses today. The connections are therefore **read-only**: BetterDB refuses `CLIENT KILL`, `CONFIG SET`, `SLOWLOG RESET`, `COMMANDLOG RESET`, `LATENCY RESET` and every write command on them, on the server side. The agent re-reads the Secret when it changes, so password rotation needs no action. **No pods are restarted** and no instance spec is modified.

## Install

The hub installs the chart into `everest-system`. Set the BetterDB URL and agent token as Helm values (the Settings → BetterDB panel in OpenEverest shows them but cannot change them):

```bash
helm install betterdb-openeverest oci://ghcr.io/betterdb-inc/charts/betterdb-openeverest \
  --namespace everest-system \
  --set betterdb.url=wss://<workspace>.app.betterdb.com/agent/ws \
  --set betterdb.token=<agent token>
```

Or afterwards, on the installed release:

```bash
helm upgrade betterdb-openeverest oci://ghcr.io/betterdb-inc/charts/betterdb-openeverest \
  --namespace everest-system --reuse-values \
  --set betterdb.url=wss://<workspace>.app.betterdb.com/agent/ws \
  --set betterdb.token=<agent token>
```

or point `betterdb.existingSecret` at a Secret with keys `url` and `token`.

The **Open in BetterDB** button links to the BetterDB host taken from `betterdb.url`. If the agents reach BetterDB at an address a browser can't open, such as an in-cluster `ws://…svc` URL, set `betterdb.dashboardUrl` to BetterDB's web address (chart 0.2.0 or later):

```bash
helm upgrade betterdb-openeverest oci://ghcr.io/betterdb-inc/charts/betterdb-openeverest \
  --namespace everest-system --reuse-values \
  --set betterdb.dashboardUrl=https://monitor.example.com
```

With `betterdb.existingSecret`, add a `dashboardUrl` key to that Secret instead.

Full guide, including self-hosted BetterDB and private CAs: [docs.betterdb.com/install/openeverest](https://docs.betterdb.com/install/openeverest).
