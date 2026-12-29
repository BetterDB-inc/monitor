---
title: Kubernetes (Helm)
parent: Install
nav_order: 2
# Keep the published URL stable (/kubernetes) now that the file lives under
# install/ — README, the website, and other docs link to it absolutely.
permalink: /kubernetes/
---

# Kubernetes Guide

BetterDB Monitor ships an official Helm chart. The chart deploys the monitor
itself; the Valkey/Redis instance it watches (and the optional PostgreSQL for
durable history) run wherever they already run — in-cluster, managed, or on a
VM.

## Run the betterdb-monitor Helm chart

```bash
helm repo add betterdb https://docs.betterdb.com/charts
helm repo update
helm install betterdb-monitor betterdb/betterdb-monitor \
  --namespace betterdb --create-namespace \
  --set db.host=my-valkey.default.svc.cluster.local \
  --set db.password=yourpassword
```

Open the dashboard:

```bash
kubectl port-forward -n betterdb svc/betterdb-monitor 3001:3001
# http://localhost:3001
```

`db.host` can be omitted — the monitor starts without a connection and you add
one in the UI. Inside a cluster, use the Kubernetes service DNS name of your
database (`<service>.<namespace>.svc.cluster.local`), not `localhost`.

BetterDB also uses that name to find the pods behind the Service and read their
memory limit. Where Valkey runs in another namespace than BetterDB's, list that
namespace in `podMemoryLimits.namespaces`. See
[Memory limits of the monitored pods](#memory-limits-of-the-monitored-pods).

## Override default values

Create a `values.yaml` with the values you want to override (see the annotated
defaults in
[charts/betterdb-monitor/values.yaml](https://github.com/BetterDB-inc/monitor/blob/master/charts/betterdb-monitor/values.yaml)),
then pass `-f values.yaml` to `helm install` / `helm upgrade`. A typical
production profile:

```yaml
db:
  host: my-valkey.default.svc.cluster.local
  existingSecret: my-valkey-auth        # key: db-password

storage:
  type: postgres                        # durable monitoring history
  existingSecret: my-monitor-storage    # key: storage-url

auth:
  bootstrapAdmin:
    existingSecret: my-monitor-owner    # keys: email, password

ingress:
  enabled: true
  className: nginx
  hosts:
    - host: monitor.example.com
      paths:
        - path: /
          pathType: Prefix
  tls:
    - hosts: [monitor.example.com]
      secretName: monitor-tls
```

`auth.bootstrapAdmin` creates the workspace owner at first start, so nobody
reaching the ingress can register as the owner before you do. See
[Creating the owner at startup](../user-control.md#creating-the-owner-at-startup)
for what to do with the Secret afterwards.

## Persistent storage

Two kinds of state, two knobs:

- **Monitoring history** (slowlogs, metrics, anomaly events) lives in the
  storage backend, not on the pod's disk. The default `storage.type=memory`
  is ephemeral — history disappears on pod restart. Set
  `storage.type=postgres` and `storage.url` (or `storage.existingSecret`)
  for history that survives restarts and rescheduling.
- **License state** (offline tokens, the online outage-grace token) is kept
  under `/app/data`. Enable `persistence.enabled=true` to back it with a
  PersistentVolumeClaim so paid tiers survive rescheduling. The chart sets
  `fsGroup: 1001` to match the image's non-root user, so no manual `chown`
  is needed (unlike Docker volumes).

## Overriding configuration

Every environment variable from [Configuration](../configuration.md) can be set
through the chart. First-class values exist for the common ones (`db.*`,
`storage.*`, `license.*`, `telemetry`); everything else goes under `extraEnv`:

```yaml
extraEnv:
  - name: ANOMALY_PROMETHEUS_INTERVAL_MS
    value: "15000"
  - name: OTEL_EXPORTER_OTLP_ENDPOINT
    value: "http://otel-collector.observability:4318"
```

Secrets never need to be inlined: `db.existingSecret`,
`storage.existingSecret`, `license.existingSecret`,
`license.offline.existingSecret`, and `auth.bootstrapAdmin.existingSecret` all
reference Secrets you manage yourself
(External Secrets, SealedSecrets, plain `kubectl create secret`, …).

### Air-gapped licensing

```bash
kubectl create secret generic betterdb-license -n betterdb \
  --from-file=license.jwt=/path/to/betterdb-license.jwt
```

```yaml
license:
  offline:
    existingSecret: betterdb-license
persistence:
  enabled: true
```

With an offline token and no online key the monitor makes zero outbound
requests. Details: [Offline licenses](../offline-licenses.md).

## Prometheus Operator and Grafana

If the cluster runs kube-prometheus-stack (or any Prometheus Operator setup),
the chart can wire the monitor into it: a `ServiceMonitor` to scrape
`/api/prometheus/metrics`, the [alert pack](../alertmanager-rules.yml) as a
`PrometheusRule`, and the Grafana dashboard pack as ConfigMaps for the Grafana
sidecar.

```yaml
metrics:
  existingSecret: betterdb-scrape   # key metrics-token; omit for an open endpoint
  serviceMonitor:
    enabled: true
    labels:
      release: kube-prometheus-stack
  prometheusRule:
    enabled: true
    labels:
      release: kube-prometheus-stack
  grafanaDashboards:
    enabled: true
    namespace: monitoring
```

The `release` label has to match your Prometheus's `serviceMonitorSelector` and
`ruleSelector`. Every alert names the monitored instance in its `connection`
label, so one monitor watching many instances raises one alert per instance
(except `BetterDBUnresolvedCriticalAnomalies` and `BetterDBPersistentAnomalies`,
which are fleet-wide per monitor and carry `job`/`namespace`/`instance` instead).
Enable `grafanaDashboards` on one release per Grafana: the dashboards have fixed
UIDs, so a second release publishing to the same Grafana overwrites the first
one's, and each dashboard's "Scrape job" picker already covers every release.
See the [chart README](https://github.com/BetterDB-inc/monitor/tree/master/charts/betterdb-monitor#prometheus-operator--kube-prometheus-stack)
for the token Secret and dashboard folder details.

## Memory limits of the monitored pods

Valkey reports the host's RAM as `total_system_memory`, also in a container, so
the memory limit that gets a Valkey pod killed has to be read from the pod. The
chart gives BetterDB's ServiceAccount a Role with `list` on pods and endpoint
slices, and nothing else, in the release namespace. BetterDB finds the pod of a monitored node by
its IP and reads the memory limit of the container that exposes the node's
port.

```yaml
podMemoryLimits:
  enabled: true
  namespaces: [valkey, cache]   # where the Valkey pods run; empty = the release namespace
  # clusterWide: true           # or every namespace, with a ClusterRole
```

The default covers the release namespace only. When Valkey runs in another
namespace, as in the install above, no pod is found until that namespace is
listed in `podMemoryLimits.namespaces` (or `clusterWide` is set).

The lookup works for a node addressed by:

- **its pod's IP**, as the nodes of a cluster or Sentinel connection are, which
  BetterDB finds from the topology;
- **a pod's name behind a headless Service**, such as
  `valkey-0.valkey-headless.valkey.svc.cluster.local`;
- **the name of its Service**, such as `my-valkey.default.svc.cluster.local` in
  the install above. BetterDB finds the pods behind the Service from its
  endpoint slices.

When several pods are behind a Service, their limit is used only when they all
have the same one. When they do not, or the connection names the Service by its
IP and not its name, set the
[memory limit of the connection](../configuration.md#memory-limit-of-a-connection)
yourself. Do the same when the Service is that of a TCP proxy, such as HAProxy, in
front of Valkey: the limit found is then the proxy's. A Service with several ports has to use the port the pod listens on,
unless the pod has a single container. BetterDB logs once when a name is of no
pod or Service where it looks.

Installing it needs the right to create Roles (a ClusterRole for
`clusterWide`). Where the installer has none, set `podMemoryLimits.enabled`
to `false`. The chart creates its ServiceAccount either way. A node that is not a pod where BetterDB may look, a pod without a
memory limit, and a node reached through a load balancer or a NodePort keep the
host's RAM. A release upgraded with
`--reuse-values` from a chart before this block keeps no access until
`podMemoryLimits.enabled=true` is set.

## Upgrade the helm chart

```bash
helm repo update
helm upgrade betterdb-monitor betterdb/betterdb-monitor \
  --namespace betterdb --reset-then-reuse-values
```

`--reset-then-reuse-values` (Helm 3.14+) keeps your overrides and picks up the
new chart's defaults; `--reuse-values` would keep the old defaults too. On
older Helm, export the overrides already stored on the release and pass that
file. A values file written by hand can omit a connection or storage setting
that was applied only with `--set`, and the upgrade then drops it:

```bash
# The overrides can hold credentials: mktemp creates a file only you can read.
values="$(mktemp)"
helm get values betterdb-monitor -n betterdb -o yaml > "$values" &&
  helm upgrade betterdb-monitor betterdb/betterdb-monitor \
    --namespace betterdb -f "$values"
rm -f "$values"
```

Either way, an override stored on the release wins over the new default. A
release installed from a full copy of the chart's `values.yaml` stores the old
`startupProbe.failureThreshold` (30, 150 seconds), which a long first start
after an update can exceed, restarting the pod again and again. Check with
`helm get values betterdb-monitor -n betterdb`, and if it is set, add
`--set startupProbe.failureThreshold=120` to the upgrade.

Upgrading from a chart that did not read pod memory limits. With
`hyperspikeOperator.enabled=true` the pod already ran as the chart's
ServiceAccount, and only the first point applies:

- It needs the right to create ServiceAccounts, Roles and RoleBindings. With
  `podMemoryLimits.enabled=false` it needs only the first.
- The pod moves from the namespace's `default` ServiceAccount to the chart's
  own, named after the release. Image pull secrets or security context
  constraints bound to `default` no longer apply to it: bind them to the new
  ServiceAccount.
- With `podMemoryLimits.enabled=false` and `hyperspikeOperator.enabled=false`
  the pod has no ServiceAccount token. A sidecar that signs in with that token,
  such as the Vault agent injector's, no longer finds it.
- `helm rollback` to the earlier chart keeps that ServiceAccount
  (`helm.sh/resource-policy: keep`), as the Deployment keeps its name and could
  create no pod without it. `helm uninstall` leaves it behind too: delete it
  with `kubectl delete serviceaccount betterdb-monitor -n betterdb`.

The default image tag is pinned to the chart's `appVersion` (the `-no-ai`
variant), so `helm upgrade` after a `repo update` moves you to the release the
chart was published for — no `:latest` surprises. The chart version equals
the monitor version it deploys (chart 0.56.0 runs monitor 0.56.0), and a new
chart is published with every monitor release, so `helm search repo betterdb
--versions` lists which release each chart deploys. Release notes:
[Updating](../updating.md).
