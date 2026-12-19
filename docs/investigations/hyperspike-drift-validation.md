# Hyperspike valkey-operator config drift: validation and BetterDB design

Recorded on 2026-12-19 on kind (Kubernetes v1.31.0), operator v0.5.4 (chart 0.5.4, commit
0024771), Valkey 9.2.1, one Valkey CR with 3 shards and 1 replica each (6 pods) and 3000 keys.
The CR outputs are in `proprietary/actions/__tests__/fixtures/hyperspike/`.

## Design

**What it does.** A connection can be marked as managed by the hyperspike operator, with the CR's
namespace and name. BetterDB then reads drift from the CR, offers two fixes for each drift entry
it can act on, and runs the chosen one through the existing approval, gate, runner and audit
flow.

**Connection setting.** `managedBy: { kind: 'hyperspike', namespace, name, refreshSeconds? }` on
`DatabaseConnectionConfig`, stored in a new nullable `managed_by` TEXT column added the same way
as `node_availability_zones` (#704): `ADD COLUMN` at startup, idempotent. An older build ignores
the column, so the change rolls back. Absent means none, and every existing code path checks for
it before doing anything new, so unmanaged connections behave as before. It is set with
`PATCH /connections/:id/managed-by` and a dialog on the Actions settings tab. Kubernetes access is
the pod's own ServiceAccount; nothing accepts or stores a kubeconfig or token.

**Reading drift** (`proprietary/actions/operators/`). `kube-client.ts` makes a GET and a merge
patch with the in-cluster token. It's taken from the agent's client, which that package does not
export, with a timeout added. `hyperspike.ts` is the operator-specific part:
- It parses the CR.
- It maps pods to nodes: `status.nodes[].id` is the cluster node id, matched against the
  `CLUSTER NODES` ids BetterDB sees, and a pod with no match is shown as unmapped.
- It classifies errors into separate states: `not_in_cluster`, `forbidden` (403), `not_found`
  (404), `unreachable`, `no_drift_reporting` (a CR with neither `status.configDrift` nor the
  `ConfigDrift` condition, i.e. a release before v0.5.3) and `error`.
- It holds the live-directive table by operator release, read from
  `status.workload.operatorVersion`: none before v0.5.0, the 30 directives in v0.5.0 to v0.5.4,
  and `may_restart` for an unknown or newer release.

`OperatorDriftService` polls with GET only (the Role has no watch) and caches for 10 seconds.
`GET /actions/operator-drift` serves the view. Each entry links BetterDB's own open `config_set`
drift proposals for the same parameter instead of repeating them.

**Gating.** An entry is actionable only when all of these hold:
- the directive is in BetterDB's `CONFIG_DRIFT_PARAMETERS` and the operator applies it live;
- it is not `maxmemory`, `maxmemory-policy` or `maxclients`;
- the entry is not `declared` (the operator owns those);
- `extraConfig` does not already set the directive under another name (an alias such as
  `commandlog-slow-execution-max-len` for `slowlog-max-len`); such an entry is read-only;
- its pod is mapped.

Discover then reads each drifted node and proposes only the entries whose node still holds the
value the operator lists, so a node already set back is not proposed again before the
operator's next check.

Every other entry is shown read-only with the reason. On v0.5.4 that leaves the slowlog and
latency thresholds and the listpack and intset encoding sizes, 10 directives in all.

**New kind `operator_config`** (`kinds/operator-config.kind.ts`), with two modes per drift group:
- `add_to_cr` sets the directive in `spec.extraConfig`, which reaches every node. When the
  drifted nodes hold different values, the proposal carries one candidate per value with its
  diff, and the admin picks one at approval.
- `revert_node` sends `CONFIG SET <directive> <expected>` to the drifted node only, through the
  same `callNode` path as `config_set`.

`extraConfig` is edited by `extra-config.ts`, a pure function. It keeps every other byte and
refuses aliases, duplicate forms the operator does not apply live, and any value that is not one
safe word.

**Approval.** The card shows the diff, the nodes it reaches, and "applies live", "restarts pods"
or "may restart pods". A new optional handler hook, `approvalBlockers`, refuses an approval
without a value chosen, or without "patch anyway" when Argo CD, Flux, Helm or a kubectl
`last-applied-configuration` is on the CR. That blocker also says that if the tool removes a
line BetterDB added, the operator restarts every pod. "Copy diff" is always offered and is the default
there.

**Execute.** `validate` re-reads the CR, both at approval and when the runner picks the action
up. It marks the action stale, which expires it so it is proposed again, when `extraConfig` or
the drift group changed, or when the cluster's node set differs from the proposal's (a node
joined or left). When the change applies live, `execute` reads every node's `run_id` first and
patches nothing if one cannot be read. Right before the PATCH it reads the CR again and uses that
`resourceVersion`, so an operator status write in between no longer causes a 409; when that
read shows another `extraConfig`, nothing is patched and the action ends failed. The node set and
the managing tool are checked when the run starts; the nodes the run reads must be the ones
proposed. A rollback is held back (stale) when the operator release since changes whether
setting it back applies live, since a revert is approved as it is asked for. A 409 that still happens ends the
action as failed and is never retried.

When the PATCH answer is lost (a timeout or a 5xx), `execute` re-reads the CR for up to about
15s. If the new `extraConfig` shows up, the run continues to verification. If not, the action
ends unsure ("may have been applied") with Revert offered; it never records "nothing changed" for
a lost answer.

A `revert_node` is verified by reading the value back on the node and ends there; the drift
entry clears at the operator's next check. A patch is verified for up to 120s. Each poll reads
the node list again and matches nodes by cluster node id, so a pod that comes back with a new IP
is followed. It succeeds when all of these hold:
- `observedGeneration` is at least the patch's generation;
- every node returns the value from `CONFIG GET`;
- the drift entry is gone;
- when the change applies live, every node keeps its `run_id`, so none restarted. When the
  release restarts pods, or may, a restart is tolerated.

`ConfigApplied` True at that generation is the clean case. `ConfigApplied` False at that
generation (another `extraConfig` line it could not apply) with everything else true succeeds
with a warning. A progress note is written whenever a node's state changes, not on each poll,
and that keeps the 5-minute stale check from firing. The 120s limit is fixed, so a rolling
restart of a large cluster (more than about 9 pods at some 13s each) may end unverified even
though it completes.

The result keeps per-node before/after and `operatorPatch` (resourceVersion before and after,
generation, diff). The approver is on the action row. CONFIG REWRITE is never sent on a managed
connection: `config_set` drops `persist` there.

**Rollback** uses the existing revert flow. It creates a new action, gated and approved by the
admin who asks for it. For `add_to_cr` it sets the line to the value `extraConfig` had before,
or to the operator's expected value when the line was newly added (never removing it, since
removal rolls the pods). It runs only while `extraConfig` is exactly what the patch left, and
expires otherwise. Since it undoes BetterDB's own patch, it is not blocked by an operator release
change or by a deployment tool that appeared since. For `revert_node` it sets the node back to the value it had before the
action, and the operator reports the drift again.

**Direct fixes on managed connections.** A `config_set` drift proposal there says the operator may
revert it or report it as drift. After one operator refresh plus 60 seconds, a succeeded fix is
read again on each node it changed and compared with the approved value, not with the other
nodes. A mismatch is added to the action's warnings.

**Helm.** `hyperspikeOperator.enabled` is false by default. When it is on, the chart creates a
ServiceAccount (token automounted), and in each listed namespace a Role with `get` and `patch` on
`hyperspike.io/valkeys` limited by `resourceNames`, plus a RoleBinding.

**Boundaries.** All new server code is in `proprietary/actions`, which already holds the kinds.
`packages/shared` gets only types. No breaking change, no migration that can't be rolled back,
and no new licence boundary. Operator-specific code sits behind `hyperspike.ts` and the
`operator` field, so the official operator can be added as another implementation later.

## Phase 1 results

Refresh was 30s (`nodeStatusRefresh` in the operator ConfigMap, which is read only at startup, so
the operator was restarted), except the first run of test 2.

| # | Test | Expected | Observed | Result |
|---|---|---|---|---|
| 1 | First insert of `slowlog-log-slower-than 5000` into empty extraConfig | All nodes updated, UIDs unchanged | 6/6 nodes at 5000 in ~4s; UIDs and restart counts unchanged; `ConfigApplied` True, reason Applied, observedGeneration 2; event `Applied without a restart: slowlog-log-slower-than "5000" on 6 nodes` | Pass |
| 2 | Undeclared drift: `CONFIG SET slowlog-max-len 256` on vk-1 | Reported, left alone | Default 5m refresh: in status after 287s. 30s refresh: after 15s. Entry `{pod: vk-1, directive: slowlog-max-len, expected: "128", live: "256"}` (no `declared`); condition `ConfigDrift` True/Drifted `slowlog-max-len "256" on vk-1, expected "128"`; Warning event `ConfigDrift`/Report, related Pod vk-1: `vk-1: slowlog-max-len is "256", not "128" (not in extraConfig, so the start value; left as it is)`. Value left at 256 | Pass |
| 3 | Same key, different values on vk-1 (256) and vk-2 (512) | One entry per pod | Two entries; condition message lists both; one event for vk-2 | Pass |
| 4 | Declared drift: `CONFIG SET` of a key in extraConfig | Set back, reason Restored | Set back within one refresh, and a `ConfigDrift`/Restore event was raised. **But** while undeclared drift existed on other pods the condition stayed `Drifted`; `Restored` only shows when nothing else drifts. On a clean CR: `False/Restored`, `Set back: slowlog-max-len "1000" on vk-3, expected "256"` | Pass, with caveat |
| 5 | Resolve A: add the drifted key (256) to extraConfig | All nodes updated, drift cleared, no restart | 6/6 at 256 in 2s; drift cleared; `ConfigDriftResolved` event; `Applied without a restart: slowlog-max-len "256" on 5 nodes`; UIDs unchanged | Pass |
| 6 | Resolve B: `CONFIG SET` back to expected on vk-2 | Drift cleared | Entry removed after 13s; `ConfigDriftResolved` event `vk-2: slowlog-max-len is no longer "512"` | Pass |
| 7 | Remove a live line from extraConfig | Rolling restart, healthy | All 6 pods replaced (new UIDs) in 77s, one at a time; nodes back to default 128; DBSIZE 1008/988/1004 before and after (3000 keys); `cluster_state:ok`, 16384 slots; primaries and replicas swapped roles | Pass |
| 8 | Add `tcp-backlog 1024` | Rolling restart | All 6 pods replaced in 77s; `tcp-backlog` 1024 on every node | Pass |
| 9 | Invalid value `latency-monitor-threshold notanumber`, with `hz 20` | Conditions, events, others still apply | API accepted the CR. `ConfigApplied` False/Failed, message per node `argument couldn't be parsed into an integer`; Warning `ConfigFailed` event; `hz 20` applied on all nodes, no restart. **A pod deleted afterwards crash-looped** with `FATAL CONFIG FILE ERROR ... 'latency-monitor-threshold notanumber'` until the line was removed | Pass, with a bug (below) |
| 10 | Alias: `CONFIG SET commandlog-slow-execution-max-len 300` | Reported as slowlog-max-len? | Yes: entry `slowlog-max-len`, live "300". Putting `commandlog-slow-execution-max-len 300` in extraConfig **rolled all pods** (not live), and then the operator reported **false drift on all 6 pods** (`expected "128"`, live "300") although valkey.conf sets 300 | Answered; bug (below) |
| 11 | RBAC: ServiceAccount with get/patch on `valkeys` limited to `resourceNames: [vk]` | Read status, patch spec; nothing else | With a token-only kubeconfig: get vk and patch spec allowed; list, watch, delete, create, status subresource, other names, other namespaces, Secrets, Pods and ConfigMaps all 403. A name not in resourceNames returns **403, not 404**. RBAC cannot restrict which spec fields are patched | Pass |
| 12 | Patch with stale resourceVersion | 409 | 409 Conflict (as admin and as the ServiceAccount); fresh resourceVersion 200 | Pass |
| 13 | Upgrade v0.5.1 to v0.5.4 (second kind cluster) | CRDs upgraded? Pods restart? | The operator applied its CRDs at startup (log `applied CRD ... valkeys.hyperspike.io`); the CRD gained `status.configDrift`; the existing CR got the `ConfigDrift` condition (NoDrift). Pod UIDs, restart counts and the StatefulSet revision unchanged: no restart | Pass |

Gate tests 1, 2, 5, 6, 11 and 12 passed, so Phase 2 went ahead.

### Where the background was wrong or incomplete

- "Declared drift is set back, with reason Restored": it is set back, but the condition shows
  `Restored` only when no undeclared drift is listed at the same time. The Restore event is the
  reliable signal.
- Using an alias in extraConfig is not live and leaves permanent false drift. The background
  only asked the question.
- The `ConfigDrift` condition keeps its last `Restored` message after the directive is removed
  and every pod is replaced (seen after tests 7 to 9).
- With `resourceNames`, a missing CR and a name outside the Role are both 403 unless the name is
  the one granted; only then is a missing CR a 404.
- The upgrade needs no CRD step with the default (cluster-wide) install. With `watchNamespaces`
  the docs say the CRDs must be applied by hand; not tested.

### Bugs and rough edges for the operator's maintainer

1. **An invalid live value stays in valkey.conf and breaks the next restart.** Repro: add
   `latency-monitor-threshold notanumber` to extraConfig, then `kubectl delete pod <any>`. The pod
   crash-loops with `FATAL CONFIG FILE ERROR`. The CR is accepted and `ConfigApplied` is False,
   but nothing stops the bad line from reaching the ConfigMap. A rejected CONFIG SET could keep
   the old value out of valkey.conf, or a webhook could check the value.
2. **Aliases are not understood.** Repro: put `commandlog-slow-execution-max-len 300` in
   extraConfig on Valkey 9.2. The pods roll, then every pod is reported as drifted on
   `slowlog-max-len` with expected 128. `SetsDirective` and the live table only know one name
   for each setting.
3. **`Restored` is hidden by other drift**, and **the last `Restored` message never clears**.
   Repro: drift an undeclared key on one pod and a declared key on another; the condition stays
   `Drifted`. Later remove the declared line; the condition still says `Set back: ...`.
4. `ConfigDrift` and `ConfigApplied` are set with `observedGeneration`, but drift is refreshed
   without a generation change. A reader cannot tell when the list was last checked. A
   `lastCheckedTime` would help.

## End to end (Phase 3)

Same kind cluster and Valkey (refresh 30s). BetterDB built from this branch
(`betterdb/monitor:drift-e2e`) and installed with its own chart:
`hyperspikeOperator.enabled=true`, one Valkey (`drift/vk`), Postgres storage, and
`BETTERDB_CONFIG_ACTIONS=true`. The Pro licence came from a test-only entitlement stub with
`LICENSE_ALLOW_UNSIGNED=true`. All steps used the API the UI calls, signed in as the
workspace owner. The CR carried kubectl's `last-applied-configuration`, so every patch needed
"patch anyway".

| # | Test | Observed | Result |
|---|---|---|---|
| 1 | Drift vk-1 `slowlog-max-len 256`, approve "add to the CR" | Shown in BetterDB after 24s, mapped to vk-1's node; two proposals after 28s. Approval without patch-anyway refused (`kubectl apply manages this resource...`). With it: succeeded in 9s, "Done and verified"; resourceVersion 10175 to 10260, generation 10, `ConfigApplied` True at 10; all 6 nodes 128 to 256; drift gone; pod UIDs and restarts unchanged. The vk-1 revert proposal then expired ("The problem is no longer present") | Pass |
| 2 | Drift vk-2 `latency-monitor-threshold 50`, approve "revert" | Only vk-2 sent `CONFIG SET latency-monitor-threshold 0`; 50 to 0; drift cleared; extraConfig unchanged; no restart | Pass |
| 3 | Change the CR between approval and run | A hand edit `hz 20` to `hz 21` right after approval: the action expired, "extraConfig changed since this was proposed", no patch, no restart; proposed again 55s later with a diff on the new extraConfig. (A first try that added only a comment line also cancelled correctly, but that edit rolled every pod: see below) | Pass |
| 4 | Roll back a newly added directive | `hash-max-listpack-entries 256` added (succeeded), then reverted: a new action approved by the requester, setting the line to `512` (the old value) rather than removing it; 6 nodes 256 to 512; no pod replaced; the original marked reverted | Pass |
| 5 | Remove the Role | Drift view at once: `forbidden`, "BetterDB's ServiceAccount may not read Valkey drift/vk. Grant get and patch...", no entries; the proposer logs the same and leaves proposals as they are | Pass |
| 6 | Unmanaged connection | Before marking it and after clearing it: drift view `not_managed`, operator_config capped at Observe with `not_operator_managed`; every kind's support issues identical to the baseline | Pass |

Found on the way and fixed: marking a connection as managed took up to 60s to unlock the kind
(support cache), and the confirm button said "Run on 1 node" for a patch that reaches every
node.

More for the operator's maintainer: adding only a comment line to extraConfig rolls every pod.
Comments are not stripped before the config hash.
