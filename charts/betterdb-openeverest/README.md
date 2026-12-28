# betterdb-openeverest

The BetterDB plugin for [OpenEverest](https://openeverest.io). It adds a **BetterDB** tab to
Valkey instances and streams each enabled instance to BetterDB Cloud or a self-hosted BetterDB:
metrics, slow commands and COMMANDLOG, clients, ACL log, cluster topology and keyspace analytics.

The chart installs:

- a `Plugin` CR (`extensions.openeverest.io/v1alpha1`) with a `clusterDetailTab` scoped to
  `providers: [valkey]` and a `settingsPanel` for the BetterDB URL and agent token;
- one Deployment of `betterdb/agent` in `openeverest` mode: the plugin backend behind
  OpenEverest's plugin proxy, plus one agent connection per Valkey node of every enabled instance;
- a Service, a ServiceAccount, a ClusterRole/Role set that reads Instances, connection Secrets
  and pods (never writes a database CR), and optionally a settings Secret.

Needs BetterDB Cloud or a self-hosted Monitor 0.57.0 or later. Full guide:
[docs.betterdb.com/install/openeverest](https://docs.betterdb.com/install/openeverest).

## Install

```bash
helm install betterdb-openeverest oci://ghcr.io/betterdb-inc/charts/betterdb-openeverest \
  --namespace everest-system \
  --set betterdb.url=wss://<workspace>.app.betterdb.com/agent/ws \
  --set betterdb.token=<agent token>
```

Then open a Valkey instance, pick the BetterDB tab and press **Enable**.

The URL and token (and the optional dashboard URL) come from Helm values or
`betterdb.existingSecret`, and only from there: the settings panel in OpenEverest shows them
read-only. The backend is a ClusterIP Service any pod
can reach, so it offers no way to repoint the agents; `networkPolicy.enabled` additionally keeps
anything but everest-server from reaching it. Changes to the Secret are picked up without a
restart.

## How credentials work

Enabling calls OpenEverest's `GET …/instances/{name}/connection` with the user's own session
token; OpenEverest answers 200 only to users with the `read-connection` permission on that
instance, so a 403 refuses the request. The plugin's ServiceAccount then reads the instance's
connection Secret (`<instance>-conn`) and re-reads it when it changes, so password rotation
reconnects on its own. provider-valkey publishes the `default` admin user, so the agent runs
**read-only**: BetterDB refuses `CLIENT KILL`, `CONFIG SET`, `SLOWLOG`/`COMMANDLOG`/`LATENCY RESET`
and every write on these connections. No pod is restarted and no database CR is modified.

## Values

| Value | Default | Description |
|---|---|---|
| `betterdb.url` | `""` | Agent URL: `wss://<workspace>.app.betterdb.com/agent/ws` (Cloud) or `wss://<host>/api/agent/ws` (self-hosted). |
| `betterdb.token` | `""` | Agent token from BetterDB (Connections → Via Agent). |
| `betterdb.dashboardUrl` | `""` | Web URL of that BetterDB, where **Open in BetterDB** leads (e.g. `https://monitor.example.com`). Set it when the agents reach BetterDB at an address browsers cannot open, such as an in-cluster `ws://…svc` URL. Empty: derived from `betterdb.url` (`ws` → `http`, `wss` → `https`, same host). Only `http(s)` URLs without a user name or password are used; anything else is ignored and logged. |
| `betterdb.existingSecret` | `""` | Existing Secret with keys `url` and `token`, and optionally `dashboardUrl`, instead of the values above. Setting `betterdb.dashboardUrl` as well fails the install: put the key in the Secret. |
| `betterdb.ca` | `""` | PEM bundle to trust, on top of the public roots, for a self-hosted Monitor behind a private CA (own Secret, mounted, `BETTERDB_CA_FILE`). |
| `betterdb.existingCaSecret.name` / `.key` | `""` / `ca.crt` | Existing Secret holding that bundle instead of `betterdb.ca`. |
| `betterdb.caFile` | `""` | Path to a CA bundle already mounted via `extraVolumes`; ignored when `betterdb.ca` is set. |
| `betterdb.existingFingerprintSecret` | `""` | Secret with `key` (32+ random bytes, base64) to tag redacted secrets with, instead of the chart-generated one. Needed with `helm template`/GitOps. |
| `watchNamespaces` | `[]` | Namespaces whose Instances, Secrets and pods the plugin may read. Empty: cluster-wide. |
| `rbac.readPods` | `true` | Let the plugin list pods there, for the memory limit of each Valkey node's pod. Valkey reports the host's RAM, not its container's limit. Only `false` turns it off: the rule is left out, the plugin does not ask for pods, and nodes are monitored without a limit. A self-hosted Monitor uses the limit from the release after 0.62.0. |
| `openeverest.apiUrl` | `""` | OpenEverest API for the authorization check; empty uses the in-cluster default. |
| `openeverest.clusterName` | `main` | OpenEverest's name for this Kubernetes cluster. |
| `plugin.name` | `betterdb` | Plugin CR name; cluster-scoped, one install per OpenEverest. |
| `plugin.compatibleHostVersions` | `""` | Semver range of host versions to accept; empty skips the check. |
| `networkPolicy.enabled` | `true` | Admit only everest-server pods (`networkPolicy.serverPodSelector`, in `networkPolicy.openeverestNamespace` or the release namespace) to the backend. Needs an enforcing CNI. |
| `image.tag` | `""` | Empty resolves to the chart's `appVersion`. |
| `replicaCount` | `1` | Keep at 1: a second pod would open duplicate connections. |

`helm.sh/resource-policy` is not set on the settings Secret or the targets ConfigMap: values set
inline are re-applied on every upgrade, and the ConfigMap the backend creates is not managed by the
chart at all (it survives `helm upgrade` and is removed by `helm uninstall` only by hand).

The `<release>-fingerprint` Secret holds the random key that tags redacted secrets. The chart
generates it on install, keeps it on upgrade (through `lookup`), and keeps it on `helm uninstall`
(`helm.sh/resource-policy: keep`), because a new key changes every tag at once. `helm template` and
GitOps tools such as Argo CD cannot run `lookup` and would render a new key each time, so with them
set `betterdb.existingFingerprintSecret` to a Secret you create:

```bash
kubectl -n everest-system create secret generic betterdb-fingerprint \
  --from-literal=key="$(openssl rand -base64 32)"
```

## Checks

```bash
helm lint charts/betterdb-openeverest
helm unittest charts/betterdb-openeverest
helm template t charts/betterdb-openeverest -n everest-system -f charts/betterdb-openeverest/ci/namespaces-values.yaml
```
