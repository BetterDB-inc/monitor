---
title: Actions
nav_order: 4.1
---

# Actions

BetterDB can propose changes to a database, and with your approval make them. For some kinds you can let it make them without an approval, on [Auto](#auto-for-actions). The **Actions** page lists every change waiting for a decision, whichever part of BetterDB it comes from, and keeps a history of what was decided and what happened.

Actions need a Pro licence (the same feature as [Anomaly Detection](anomaly-detection.md)).

## Table of Contents

- [The inbox](#the-inbox)
- [Modes](#modes)
- [Auto for actions](#auto-for-actions)
- [Kinds of action](#kinds-of-action)
  - [Slot move](#slot-move)
  - [Cancel a stuck slot migration](#cancel-a-stuck-slot-migration)
  - [Forget a ghost node](#forget-a-ghost-node)
  - [Clear stale slot flags on a replica](#clear-stale-slot-flags-on-a-replica)
  - [Demote an empty primary](#demote-an-empty-primary)
  - [Retry a failed snapshot](#retry-a-failed-snapshot)
  - [Apply a recommended config change](#apply-a-recommended-config-change)
  - [Raise a limit a detector names](#raise-a-limit-a-detector-names)
  - [Fix drift the Valkey operator reports](#fix-drift-the-valkey-operator-reports)
- [Not handled](#not-handled)
- [Safety rules](#safety-rules)
- [Requirements](#requirements)
- [Activity log](#activity-log)
- [API](#api)

## The inbox

The page has three tabs.

- **Inbox** lists open items, oldest first. It shows four sources:
  - generic actions (the kinds below), which you approve or reject on this page;
  - slot moves proposed by placement, which you review on the Cluster page;
  - pending [cache proposals](ai-features.md), which you review on the Cache Proposals page;
  - open [scaling recommendations](scaling-recommendation), which you review on the Cluster page. BetterDB does not change the shard count, so there is nothing to approve; a snoozed recommendation is left out. A recommendation to add shards has the kind `scale_out`, one to remove a shard `scale_in`.

  A generic action shows the exact commands it will send, one per node, and the result of its safety checks. Approve opens a confirmation that repeats the commands and the number of nodes. Once approved, the card shows **Waiting to run**, then **Running** with each node's result as it arrives. An action that Auto approved says **Approved by Auto**.
- **History** lists closed items, newest first, with a kind filter. The **By** column shows who approved an action, or **Approved by Auto**. Expand a row to see each node's result, the warnings, the message and every safety check that was run. A config change can be reverted from here.
- **Settings** sets the mode of each kind on this connection, says who turned on Auto and when, or why Auto was set back to Approve, and lists the config parameters BetterDB no longer proposes on this cluster.

The sidebar shows the number of open items next to **Actions**. A link of the form `/actions?id=<action id>` opens the tab that holds that action.

## Modes

Each kind of action has its own mode on each connection.

| Mode | What happens |
| --- | --- |
| Observe | Nothing is proposed and nothing runs. Setting a kind to Observe expires its open proposals and any approved action that has not started. Reverts are kept. |
| Recommend | Proposals are stored and shown with their exact commands. Approving is refused. This is the default. |
| Approve | An admin can approve a proposal, and BetterDB then runs it within seconds. |
| Auto | BetterDB runs a proposal without an approval, under the same safety checks, a pace limit and a breaker. Only some kinds, and off by default; see [Auto for actions](#auto-for-actions). Slot moves have their own Auto on the Cluster page. |

A connection can be limited to a lower mode than the one you pick, for example when the install flag is off or the connection runs on a managed service. The Settings tab says why. An action that is already approved or running is not stopped by a mode change, except one that Auto approved and that has not started: lowering the kind from Auto expires it.

## Auto for actions

On Auto, BetterDB approves a proposal itself, as soon as every safety check an approval runs passes, and runs it as it runs an approved one. The kinds that can run on Auto are [cancelling a stuck slot migration](#cancel-a-stuck-slot-migration), [forgetting a ghost node](#forget-a-ghost-node), [clearing stale slot flags on a replica](#clear-stale-slot-flags-on-a-replica), [demoting an empty primary](#demote-an-empty-primary), [retrying a failed snapshot](#retry-a-failed-snapshot) and [applying a recommended config change](#apply-a-recommended-config-change). Every other kind stops at Approve, through the page and the API alike. Slot moves are not covered here: they have their own Auto on the Cluster page.

- **Switches.** Auto needs the install flag `BETTERDB_ACTIONS_AUTO=true` (see [Configuration](configuration.md)), an Enterprise licence, and sign-in. Without any of them, Auto is not offered and every kind stops at Approve. The Settings tab says which is missing only for a kind already set to Auto, for example after the flag was turned off; an install that never turned Auto on sees nothing new. The kind's own install flag and support still apply.
- **Opt-in.** An admin signed in to the web app picks Auto for a kind on the Settings tab. The dialog shows the host and port the connection points at, and the admin types the connection's name to confirm. An API token or the CLI cannot turn it on. The opt-in records who made it and when, and the host and port that were confirmed; if the connection was pointed elsewhere after the dialog showed its address, turning it on is refused. When the connection is later pointed at another address, the kind runs as Approve and an action Auto approved but not yet started expires; **Turn on Auto again** renews the opt-in for the new address. Picking any other mode clears the opt-in.
- **What it starts.** Proposals made after the opt-in, and proposals that were already open when it was made. Reverts always need an admin. A rejected proposal is held back for 7 days, as described under [Safety rules](#safety-rules); after that the same problem can be proposed again, and Auto starts it. A rejected config change is held back only while the same nodes differ on that parameter: when another node drifts on it, to any value, the new proposal includes the rejected nodes again, and Auto changes them. To keep a config parameter from being proposed, and so from being started by Auto, choose **Stop proposing this**; it lasts until the parameter is removed from the list on the Settings tab.
- **Pace.** Auto runs at most one action at a time on a cluster, and starts at most 6 in an hour. A proposal over that limit stays open: an admin can approve it, and otherwise Auto starts it on a later pass, once the limit allows. Its card says whether Auto starts it on its next check, or what holds it.
- **Checks.** Auto approves a proposal only when every safety check an approval runs passes, and the runner runs them again right before the action starts, as for an approved action. They are not run again between the commands of one action: there, only the kind's own reads are repeated, such as the value of each node before a config change sets it. An action Auto approved that has not started expires when the kind is lowered from Auto, the opt-in is renewed, the connection is pointed at another address, or the install flag, the licence or sign-in goes away. A short loss of the connection does not expire it; the action waits for its checks as an approved one does.
- **Breaker.** When two actions of the same kind that Auto started on the same connection end **Failed**, **Blocked**, or with a node **maybe sent**, within 24 hours, the kind goes back to Approve on that connection. Only actions approved after the opt-in count, and a run that a restart stopped before it sent anything does not. Auto is also dropped when the connection comes to be reached through an agent, which cannot send changes. The drop is recorded in the activity log as `action.mode` by `system:actions`, sent as the `action.auto.dropped` webhook, and shown on the Settings tab with its reason and time. Auto stays off until an admin turns it on again.
- **Config changes on Auto** do not run `CONFIG REWRITE`: a change Auto made is not written to the config file.

## Kinds of action

### Slot move

Slot moves keep their own policy, approvals and verification on the Cluster page (see [Running a plan](anomaly-detection.md#running-a-plan)). The Settings tab shows their mode read-only and links there.

### Cancel a stuck slot migration

- **Detects:** an atomic slot migration (Valkey 9.0+) that the [`slot_migration_stuck`](anomaly-detection.md#slot_migration_stuck) detector reports. Legacy `MIGRATING`/`IMPORTING` moves and Redis migrations are not handled. A migration that a slot move of BetterDB's own is running is left to that slot move.
- **Sends:** `CLUSTER CANCELSLOTMIGRATIONS` to the source node of the migration, once.
- **Stops it:** the migration is no longer running (the proposal expires), or the node is also the source of another running migration. `CLUSTER CANCELSLOTMIGRATIONS` cancels every migration the node is the source of, so BetterDB only sends it when each of those is one it proposed to cancel. A migration that only imports into the node is not affected and does not stop the cancel.
- **Verifies:** it reads the node's migrations once a second for up to 30 seconds and is done when the stuck jobs are gone. The source node's own listing decides whether a job still runs, also when the target already lists its import as failed.
- **A node that does not answer** does not switch the kind off. The server version is judged on the primaries that answered, since a stuck migration often has one that doesn't.
- **Revert:** none. Start the migration again if it is still wanted.
- **Highest mode:** Auto.
- **Install flag:** `BETTERDB_SLOT_MIGRATION=true`.
- An install without sign-in may approve it, as it can already run the same command from a slot rebalance. The activity log records an anonymous actor with the request IP. In cloud mode, where workspace roles are not checked yet, it needs sign-in like the other kind.
- When the stuck jobs on a node change, the open proposal for that node is replaced by one for the new set. A proposal goes stale as soon as the detector sees one of its jobs making progress again, since the command would stop that job too.

### Forget a ghost node

When a cluster node is replaced, for example a Kubernetes pod that comes back with a new node id at the same address, the other nodes can keep the old id in their tables, marked `fail`. That id never goes away by itself. The fix is `CLUSTER FORGET <id>` on every node that still lists it, inside the ban that each node puts on a forgotten id: a node that still knows the id gossips it back to the others once their ban ends. The ban is `cluster-blacklist-ttl` seconds on a server that has that setting, and 60 seconds on one that does not, which is also its default.

- **Detects:** the stale-twin case of the [`ghost_membership`](anomaly-detection.md#checks-that-run-once-per-cluster) event, a failed id at the same address as the live node that replaced it, held for 90 seconds. The other two cases of that event, two live ids on one address and a node announcing a loopback address, are never proposed: `CLUSTER FORGET` would make them worse. Cluster mode only, not under Raft.
- **Proposes,** for each ghost id, when a fresh `CLUSTER NODES` from every node shows that:
  - every node that lists the id marks it `fail`. `fail?` or `noaddr` alone is not enough: a live node whose old address another node took is marked `noaddr` too, for a while;
  - no node shows the id owning slots;
  - no node is a replica of the id. Such a replica has to follow a live primary first;
  - no node marks another member `fail`, and no node lists a member the cluster's node list does not have yet. A node BetterDB cannot read may still know the id and gossip it back, so it waits. Other ghost ids that the cluster's node list marks `fail` are not members: they are not read, like the id being forgotten;
  - each node answers as itself: a reply from an address that answers with another node id does not count;
  - a live node answers at the address the `ghost_membership` check found the id at. Without one, the id's node may only be down;
  - no node has a slot migration open with the id;
  - at least one node still lists it.
- **Sends:** `CLUSTER FORGET <id>` to every node that lists it, all at once, after recording each one. No ghost id's own entry is ever dialled, since its address is a live node's. The action holds every node of the cluster for its few seconds.
- **Stops it:**
  - any of the checks above, on a read right before sending. The proposal goes stale when a node it does not cover starts listing the id, or a node joins or leaves the cluster; the next pass proposes again for the nodes as they are. While the `ghost_membership` check does not report the id, for example right after BetterDB restarts, a proposal or an approved action waits instead; a run that starts and finds it not reported sends nothing and fails;
  - sending starts only if that read, and the read of `cluster-blacklist-ttl` on every node it sends to, took less than 15 seconds, and the commands can go out within three quarters of the shortest ban among those nodes; otherwise nothing is sent. A node whose `cluster-blacklist-ttl` cannot be read holds the run, since its ban may be shorter;
  - a node that answers `Unknown node` had already forgotten the id and is skipped. Any other error, or a node that does not answer, is recorded for that node, and the run is not verified. BetterDB never retries.
- **Verifies:** after the commands, it reads `CLUSTER NODES` on every node, and it is done when no node lists the id. A node that still knew the id can gossip it back once the bans run out; the `ghost_membership` check then reports it again, and a new proposal follows. After a run that did not reach every node, check `CLUSTER NODES` on the nodes it did not reach: a node that shows the id without an address does not pass it on, and the `ghost_membership` check, which reads one node, may not report it again.
- **Revert:** none. A node that was forgotten but is in fact alive rejoins with `CLUSTER MEET`.
- **Highest mode:** Auto. The check right after the commands is the only one: a node that gossips the id back once the bans end is reported again by `ghost_membership`, and a new proposal follows. On Auto that proposal runs again, within the pace limit, and since each run ends **Done** the breaker does not stop a ghost that keeps coming back. If the same id is forgotten again and again, find the node that still gossips it, such as one BetterDB cannot read.
- **Install flag:** `BETTERDB_TOPOLOGY_ACTIONS=true`.
- It needs a signed-in admin. It reads every node to find what to propose, so on a connection through a read-only agent it stops at Observe, and on a managed service it stops at Observe.

### Clear stale slot flags on a replica

After slots move between primaries, a replica can keep reporting some of them as migrating or importing on its own line of `CLUSTER NODES` (valkey#1664), long after its primary finished the move, for example after the replica restarted with the flag still in its `nodes.conf`. The flag is stale. A replica refuses `CLUSTER SETSLOT` from a client, so `CLUSTER SETSLOT <slot> STABLE` goes to its primary: a primary of Valkey 8.0 or later passes every `SETSLOT` on to its replicas before it runs it, which clears the flag on them. On a primary that has no flag for that slot it changes nothing.

- **Detects:** the migrating or importing case of the `replica_slot_state` event, on a replica's own line. The case of a replica that owns slots is never proposed: `SETSLOT STABLE` is not its fix. Cluster mode only, not under Raft.
- **Proposes,** for each such replica, when fresh reads show that:
  - the replica answers as itself and is still a replica, and its primary answers as itself; neither is marked `fail` in the cluster's node list or in their own replies;
  - the primary's own line shows no slot migrating or importing, and the slot migrations of the primary were read and none is running;
  - the primary and the replica run Valkey 8.0 or later, and the replica is in sync with it (`master_link_status:up`): a primary passes `SETSLOT` only to such replicas.

  The primary need not own the slots: the replica of the old owner keeps the migrating flag of a slot its primary gave away.
- **Sends:** `CLUSTER SETSLOT <slot> STABLE TIMEOUT 1000` to the primary, one command per flagged slot, recording each, and reads the primary's own line again before each one. The primary passes each one on to every replica in sync with it and waits up to a second for them, so all of them lose a flag for that slot; none of them should have one while the primary has none. A primary that answers `NOREPLICAS` had already passed the command on, so the run records it as **maybe sent**. The action holds the replica and its primary for its few seconds.
- **Stops it:**
  - any of the checks above, on a read right before sending. The proposal goes stale when the replica flags slots it does not cover, no longer flags them, or follows another primary. While the `replica_slot_state` check does not report the replica, for example right after BetterDB restarts, it waits instead;
  - when the cluster's members change, the next pass replaces the open proposal with one for the cluster as it is;
  - a refused command, a primary that does not answer, or a primary that started a migration meanwhile stops the run there; the result says which slots it was sent for before it. BetterDB never retries.
- **Verifies:** it reads the replica's own line right after, and it is done when none of the slots is flagged.
- **Revert:** none. Marking a slot as migrating again on a replica has no use.
- **Highest mode:** Auto.
- **Install flag:** `BETTERDB_TOPOLOGY_ACTIONS=true`.
- **Server:** Valkey 8.0 or later on every primary. Redis and older Valkey do not pass `SETSLOT` on to replicas, so it stops at Observe there.
- It needs a signed-in admin. On a connection through a read-only agent it stops at Observe, and on a managed service it stops at Observe.

### Demote an empty primary

When a primary is down while a node it has never seen takes over its slots, and it comes back with `cluster-allow-replica-migration no`, it gives up its slots, deletes its keys in them, and stays a primary with no slots in the shard of the node that took them over (valkey#2261). Nothing in Valkey changes that: the shard has one replica fewer than it should, for good. The fix is `CLUSTER REPLICATE <owner-id>` on the empty node, which makes it a replica of the node that owns the shard's slots. Valkey accepts that command only from a primary that owns no slots and holds no keys, so nothing can be lost.

- **Detects:** the `cluster_topology` warning of an [empty primary](anomaly-detection.md#checks-that-run-once-per-cluster): a shard that `CLUSTER SHARDS` lists with two primaries, one owning the shard's slots and the other none, held for 30 seconds. Cluster mode only, not under Raft.
- **Proposes,** for each such node, when fresh reads show that:
  - the node and the owner answer as themselves, and neither is marked `fail` in the cluster's node list or in their own replies;
  - the node's own line shows it a primary that owns no slots, and it lists the owner as a primary;
  - `INFO keyspace` on the node lists no keys;
  - no node is a replica of it. Its replicas would be left without a primary, so it is not proposed;
  - the owner's own line shows it a primary that owns slots, and the node's `configEpoch` is lower than the owner's. With equal epochs, or the node's higher, nothing is proposed;
  - `CLUSTER SHARDS` on the owner lists both as primaries of the same shard. An empty primary alone in its own shard, such as a node added for a scale-out before it gets slots, is never proposed;
  - no slot migration touches the owner: none in its slot migrations, none flagged on its own line.
- **Sends:** `CLUSTER REPLICATE <owner-id>` to the empty node, once, after recording it. Nothing is sent to the owner or any other node. The action holds the node and the owner for its run.
- **Stops it:**
  - any of the checks above, on a read right before sending. The proposal goes stale when the node is a replica, owns slots, holds keys or has a replica of its own, when the owner no longer owns the shard's slots, or when the epochs are no longer ordered that way. While a migration touches the owner, it waits. While the check does not report the node, for example right after BetterDB restarts, or reports it for less than 30 seconds, it waits too;
  - when the cluster's members change, the next pass replaces the open proposal with one for the cluster as it is;
  - an error reply, such as Valkey's own refusal (`To set a master the node must be empty and without assigned slots.`), stops the run and is shown as Valkey gave it. BetterDB never retries.
- **Verifies:** it reads the node's own `CLUSTER NODES` line and `INFO replication` once a second for up to a minute. It is done when the node's own line shows it a replica of the owner. The result says whether the link was up (`master_link_status:up`) within that minute; a replica still syncing after it counts as done, since the full sync from the owner goes on by itself.
- **Revert:** none. Making it an empty primary again has no use.
- **Highest mode:** Auto. The command cannot lose data: Valkey refuses it on a node that owns slots or holds keys.
- **Install flag:** `BETTERDB_TOPOLOGY_ACTIONS=true`.
- It needs a signed-in admin. On a connection through a read-only agent it stops at Observe, and on a managed service it stops at Observe.

### Retry a failed snapshot

With save points set (`save` not empty) and `stop-writes-on-bgsave-error yes`, both the defaults, one failed `BGSAVE` makes a primary refuse every write with `MISCONF`. Fixing the cause, such as a full or read-only disk, does not let writes back in: the server waits for its next snapshot that succeeds, and tries one by itself only when a save point is due. A save point counts the writes made since the last snapshot that succeeded, and the refused writes are not counted, so with the default `save 3600 1 300 100 60 10000` a primary that had fewer than 100 writes pending stays blocked until an hour after its last good snapshot. Checked on Valkey 9.2.2: with the data directory writable again, writes were still refused until one `BGSAVE` succeeded, and accepted at once after it.

- **Detects:** a primary whose `INFO persistence` reads `rdb_last_bgsave_status:err`, on the connection's own node and on the other primaries of its cluster, held from the first such read. Standalone and cluster mode. A Sentinel connection points at the Sentinel, which takes no snapshots, and the data nodes it registers by itself (`SENTINEL_AUTO_REGISTER_NODES`) are not covered: add a data node as a connection of its own for this kind to cover it.
- **Proposes,** for each such primary, once the failure has been read for 2 minutes, when fresh reads show that:
  - the node answers as the same server (`run_id`), is a primary, and its last snapshot still failed;
  - it refuses writes: `stop-writes-on-bgsave-error` is not `no` and `save` is not empty. When `CONFIG GET` is refused, writes are taken as refused;
  - no snapshot or AOF rewrite is running there;
  - no replica the primary lists in `INFO replication` would stop once writes are accepted again. A replica whose own snapshot failed too, with `stop-writes-on-bgsave-error` on, save points set and `replica-ignore-disk-write-errors no` (the defaults), stops with "Replica was unable to write command to disk" on the first write it applies: checked on Valkey 9.2.2, it exited as soon as its primary took a write. While the primary refuses writes such a replica only logs a warning for each `PING`. So BetterDB proposes `BGSAVE` on each such replica first, with the same checks and waits, and the primary once none would stop. A replica that cannot be read holds the primary;
  - the node's `fork_memory_risk` check is not at CRITICAL: a fork that may get the server killed is worse than refused writes. This holds for a replica too, when BetterDB reads it (as a connection of its own); a replica BetterDB does not read has no such check. The check is judged against the node's [memory limit](configuration.md#memory-limit-of-a-connection) when one is known. Without one it is judged against the host's RAM, which in a container is far above the limit the server is killed at. When that looks to be the case (`maxmemory` is a quarter of the host's RAM or less), the proposal still comes, as it is a guess, and its reason says that the check may read lower than it is and to check that the container has room for the snapshot. The check reaches CRITICAL only while a save runs, so it does not judge the snapshot to be sent, with or without a limit;
  - in cluster mode, the node's own `CLUSTER MYID`: the action holds the node by that id, so it does not run while another action holds the node or a slot move is open on it;
  - no save point is due within a minute (enough writes pending and its seconds about to pass since the last good snapshot): the server tries then by itself;
  - the last try is far enough back. The first try comes 2 minutes after the failure is first read; after a try that failed, the next waits 5, 10, 20, 40, then 60 minutes. A snapshot that succeeds, sent by anyone, starts the count again.
- **Sends:** `BGSAVE`, with no argument, to that node (the primary, or a replica of it), once, after recording it, on a connection that first reads `INFO server` and sends nothing unless the node answers with the `run_id` it was judged by: behind a load balancer or VIP each connection can reach another node. Never `SAVE`, which blocks the server, and never a config change.
- **Stops it:** any of the checks above, on a read right before sending. The proposal goes stale when the snapshot succeeded, the node restarted or changed role, or writes are no longer refused (on a replica: it would no longer stop). A proposal for a replica also goes stale when the primary it names is no longer a primary, or no longer lists that replica in `INFO replication` while the replica reports its link up (`master_link_status:up`), so it follows another primary. When the replica's link is down, the address it follows (`master_host` and `master_port`) decides: the proposal holds while it is the one from when it was proposed, and is stale once it is another. A link can stay down for as long as the primary refuses writes, as that primary answers the replica's `PING` with `MISCONF`. The proposal waits while the primary loads its dataset after a restart (`loading:1`), which does not show that the replica moved. While that primary cannot be read it waits too, unless the replica's link is up to another address (`master_host` and `master_port`) than when it was proposed: then it is stale, as the replica follows another node. While a child runs, a replica that would stop holds its primary, a fork is risky or a save point is about to be due, it waits. When the server answers that another child is running, nothing was sent. Another error reply stops the run and is shown as the server gave it.
- **Verifies:** it reads `INFO` on the node every 5 seconds until the snapshot ends, for up to 2 minutes: actions run one at a time, so a longer watch would hold every other action. It is done when the snapshot succeeded: writes are accepted again, or on a replica, it can apply its primary's writes again. When the snapshot fails again, the run ends **Failed** with the time of the next try. When the snapshot is still running after 2 minutes, the run stops watching and ends **Failed**, as it did not see the snapshot end, and its outcome is not measured. The next check sees how it ended and proposes another try only if it failed, waiting from when that snapshot ended. Such a run counts toward the Auto breaker only once a later try ran for the same failed snapshot of the same node, which shows that it failed: slow snapshots that succeed, on any number of nodes, never drop Auto.
- **Revert:** none. A snapshot has nothing to undo.
- **Highest mode:** Auto. The command is the one the server sends itself at its next save point, and the waits above bound it to about one fork an hour per node while the disk stays broken. Two tries that fail within 24 hours trip the [breaker](#auto-for-actions): the kind goes back to Approve, since the disk still needs a person.
- **Install flag:** `BETTERDB_PERSISTENCE_ACTIONS=true`.
- It needs a signed-in admin. On a connection through a read-only agent, on valkey-proxy or a Sentinel, and on a managed service, which often renames or refuses `BGSAVE`, it stops at Observe.

### Apply a recommended config change

The nodes of a cluster each keep their own configuration, and they drift apart: one node was missed in a rollout, or someone ran `CONFIG SET` on one node to test something. This kind sets such a node back to the value the rest of the cluster agrees on. BetterDB never picks a value itself: the value it sets is always one that other nodes of the same cluster report.

- **Detects:** a node whose value of a parameter on the list below differs from the value that at least two-thirds of the cluster's nodes hold. Every check must pass:
  - the connection is a cluster of three nodes or more, counting primaries and replicas;
  - at least two-thirds of the nodes hold the same value (8 of 12 is enough, 7 of 12 is not), and at least one node differs;
  - every node runs the same server and version. During a rolling upgrade nothing is proposed;
  - every node reports the parameter, and every node could be read. A node that does not have the parameter, or that does not answer, means no proposal for it;
  - the difference has looked the same (same value, same odd nodes) for 30 minutes. BetterDB reads the parameters from every node at most once every 10 minutes, with one `INFO server` and one `CONFIG GET` per node. The 30 minutes run from the first read that saw the difference to the latest read that sees it the same way, however many reads that takes. A read that sees a different value or a different set of odd nodes starts the 30 minutes again; a read that could not see every node proposes nothing but does not. An API restart starts the 30 minutes again.
- **Values are compared as exact strings**, as `CONFIG GET` returns them. `1gb` and `1073741824` are different strings, and that is intended: the value set is the string another node returned, so the read-back matches.
- **The parameters it covers.** Diagnostics and monitoring settings, which change nothing but their own behaviour:
  - `commandlog-execution-slower-than` (`slowlog-log-slower-than`), `commandlog-slow-execution-max-len` (`slowlog-max-len`). Valkey 8.1 and later name them `commandlog-*`; older Valkey and Redis know only the `slowlog-*` name. The pair is compared once and set with the name the server knows.
  - `commandlog-request-larger-than`, `commandlog-large-request-max-len`, `commandlog-reply-larger-than`, `commandlog-large-reply-max-len` (Valkey 8.1+)
  - `latency-monitor-threshold`, `latency-tracking`, `latency-tracking-info-percentiles`
  - `acllog-max-len`, `loglevel`
  - `cluster-slot-stats-enabled` (Valkey 8.0+; Redis has a parameter of this name with another type, so it is not offered there)

  And the encoding thresholds: `hash-max-listpack-entries`, `hash-max-listpack-value`, `list-max-listpack-size`, `set-max-intset-entries`, `set-max-listpack-entries`, `set-max-listpack-value`, `zset-max-listpack-entries`, `zset-max-listpack-value`. A new threshold applies to keys as they are written; existing keys keep their encoding until then, and a write only converts the key written from the compact encoding to the full one. The proposal says so.
- **Never touched:** any other parameter. That includes memory limits and policy, persistence, client limits and timeouts, which have side effects, every parameter that is set per node on purpose (ports, addresses, replica priority), and secrets such as `requirepass` or `primaryauth`, which are never read. Standalone primaries with replicas, with or without Sentinel, are not covered.
- **One proposal per parameter.** It names the value most of the cluster holds and every node that differs, with what each holds now, for example: "10 of 12 nodes have latency-monitor-threshold 100. 10.0.0.3:6379 and 10.0.0.9:6379 have 0." Three drifted parameters give three proposals, each approved on its own. A proposal cannot be turned around to set the other nodes to the minority value.
- **Sends:** only to the nodes that differ, primaries first, then replicas, in node id order: `CONFIG GET <parameter>`, then, once BetterDB has recorded that it is about to send, `CONFIG GET` again to check nothing changed meanwhile, then `CONFIG SET <parameter> <value>`, then `CONFIG GET` to read it back. A node that already holds the value, including one that was set to it between the two reads, is skipped.
- **Stops it:**
  - any safety check below;
  - before the change, BetterDB reads every node again. The proposal goes stale when the parameter left the list, a node that differed now holds the value or another value than the one recorded, a node that agreed no longer does, a node the proposal does not cover (one that joined since) holds another value, two-thirds no longer hold the value, the nodes no longer run the same version, or the parameter is switched off on the cluster (see below). A node or a version that can't be read holds the action;
  - a fix that failed is not proposed again for 24 hours, unless the difference changes. When the same difference comes back after a fix succeeded, it is proposed once it has been seen for 30 minutes after that fix ended;
  - a node whose value changed since the proposal is not changed. It is recorded as failed and the other nodes are still set. A node that left the cluster is recorded as not sent, and the other nodes are still set. A node whose value changes between the two reads before the set is recorded as not sent, and the other nodes are still set;
  - a node that refuses the change, or does not read back the new value: BetterDB stops there and does not touch the remaining nodes;
  - a node that does not answer after the command was sent: BetterDB records it as **maybe sent**, never as done or failed, and stops.
- **Also run CONFIG REWRITE.** The box is unticked by default. This writes the node's whole running configuration to its config file, not only this change. It fails when the node has no config file or the file is read-only. Where an operator or a Helm chart owns the configuration, change it there instead; a restart will otherwise undo this. A failed `CONFIG REWRITE` is a warning, not a failure.
- **Verifies:** every node that differed reads back the new value.
- **Revert:** within 24 hours of the end, the **Revert** button sets each node that was changed back to the value it had before. A node that may have been changed (the command was sent and got no answer, or the new value could not be read back) is included, and the confirmation lists it: the revert reads it first and sets it back only if it holds the new value. BetterDB records whether each node's config file was written, so a revert that does not write the file says which nodes go back to the undone value on restart: those whose file the change was written to. A revert that writes the file also rewrites a node it skipped whose file the change was written to. A drift fix that was reverted is not proposed again for 7 days on the same nodes, like a rejected one.
- **Stop proposing this.** Rejecting a proposal offers **Stop proposing this for `<parameter>` on this cluster**. The choice is lasting, per parameter and per cluster, and also stops an open proposal for it. After a revert, the History row offers the same with **Stop proposing this**. The Settings tab lists the parameters under **Not proposed on this cluster**, where **Remove** lets BetterDB propose them again at once, unless a rejection or revert from the last 7 days still holds one back. A parameter that was reverted, or rejected without this choice, waits 7 days after that revert or rejection ended. If the proposal closed just before the reject (it expired, or someone else rejected it), the choice is still stored and the reject answers with the proposal as it is.
- **When it comes back.** A node that restarts with its old config file drifts again. The difference is proposed again, and when a fix that still stands set that node to the same value within the last 30 days, and the node holds the value it had before that fix, the proposal says when the value was set and that it changed back.
- **The `config_drift` event** of [Anomaly Detection](anomaly-detection.md#config_drift) is separate. It compares the nodes of one replication group over its own list of parameters and does not propose anything.
- **No hazard fix is listed in this release.** The kind can also apply a fix for a confirmed config hazard. The first one planned was `cluster-crc-enabled yes` for the cluster-bus CRC check (valkey#4201). That config is not in any released Valkey, and the open change in Valkey now makes the check always on with no config, so there is nothing to set.
- **Install flag:** `BETTERDB_CONFIG_ACTIONS=true`.
- **Highest mode:** Auto. On Auto, `CONFIG REWRITE` is not run.
- It needs a signed-in admin. An install without sign-in can see the proposals but not approve them.
- **On a connection an operator runs** (see [Fix drift the Valkey operator reports](#fix-drift-the-valkey-operator-reports)), a fix for drift BetterDB finds itself says the operator may set the value back or report it as drift. **Also run CONFIG REWRITE** is not offered and never sent there. One operator drift check plus a minute after a fix succeeded, BetterDB reads each node it changed again and compares it with the value approved, not with the other nodes, which would miss an operator that set every node back. The result is added to the action's warnings in History.

### Raise a limit a detector names

Some detectors find a limit set too low for the load the cluster has. This kind raises such a limit to a value BetterDB works out from a fixed formula, on every node of the cluster, so the nodes stay alike. It never lowers a limit, and it never sets `maxmemory` (see [Not handled](#not-handled)). It also turns on one setting, active defragmentation, on the same terms.

- **Replica output buffer limit.** When a replica's output buffer sits near `client-output-buffer-limit replica`, the primary cuts the replica off during a full sync and the sync starts again, in a loop. The [`repl_buffer_pressure`](anomaly-detection.md) event reports it.
  - **Detects:** the full-sync loop itself: a replica that the detector reads at CRITICAL, or over the soft limit itself, again and again for 10 minutes, with no gap longer than 5 minutes before the first cut-off is seen and no gap longer than 15 minutes after it, since on a large primary one full sync can take that long, and seen cut off at least twice in that time (a pressured replica that vanished while `sync_full` rose). A burst over the limit that never gets a replica cut off does not count. It is measured against the limit the nodes hold now, on a primary of a cluster of three nodes or more where every node runs the same server version and holds the same replica limit. A replica the detector only remembers, neither read in the latest poll nor seen cut off, does not count as pressure; one that vanished while `sync_full` rose counts as a cut-off. BetterDB does not propose a fix for nodes that hold different limits: set them alike first.
  - **The value:** the hard and soft limits doubled, each at most 1 GiB, the soft limit never above the hard one; the seconds stay. A limit already over 1 GiB, or a soft limit already over the new hard one, stays as it is. An unlimited replica limit (hard 0) is left alone.
  - **Room:** each primary needs room under `maxmemory` for the raised hard limit on every replica it has (when only the soft limit rises, for the raised soft limit), counting the replicas the cluster lists for it as well as those connected now. A primary with no `maxmemory` is not judged, so nothing is proposed. The proposal shows the numbers.
  - **Sends:** `CONFIG SET client-output-buffer-limit "replica <hard> <soft> <seconds>"`, in bytes, which sets only the replica class.
- **Large-reply log threshold.** When a busy command keeps returning replies over `commandlog-reply-larger-than`, each of those replies takes the large-reply logging path, which costs throughput (valkey#2926). The [`large_reply_pressure`](anomaly-detection.md) event reports it.
  - **Detects:** a command logged in `COMMANDLOG GET large-reply` at least 5 times in the last hour at or over the threshold the nodes hold now, on Valkey 8.1 or later. A one-off large reply does not count, nor do entries from longer ago that the log still holds.
  - **The value:** the smallest power of two above the largest of those replies, at most 64 MiB. A log that is switched off (`-1`) is left alone: turning it on or off is your call. Replies under the new threshold are no longer logged.
  - **Sends:** `CONFIG SET commandlog-reply-larger-than <bytes>`.
- **Client limit (`maxclients`).** When connections are refused at `maxclients`, admin sessions can be locked out with them. The [`client_lockout_risk`](anomaly-detection.md) event reports it.
  - **Detects:** new `rejected_connections` on a node of the cluster in the last hour, at the `maxclients` the nodes hold now. Connections near the limit without a refusal do not count.
  - **The value:** half again, rounded up to a hundred, at most twice the value `maxclients` had before BetterDB first raised it on this connection. Each raise that ran, or failed part way, carries that value on to the next; a proposal that was rejected or expired sets nothing, and after a raise is reverted the one before it counts. At that cap nothing more is proposed.
  - **Sends:** `CONFIG SET maxclients <n>`. A node whose open file limit (`ulimit -n`) is too low refuses it, and the run stops there. Each client also uses memory on the node.
- **Replication backlog size.** A primary keeps the last `repl-backlog-size` bytes of its writes. A replica cut off for longer than that covers needs a full resync (a fork and a copy of the whole dataset) instead of a partial one. The [`backlog_coverage_risk`](anomaly-detection.md) event reports a backlog that covers less than a minute of writes.
  - **Detects:** a primary of the cluster that the event holds at WARNING or CRITICAL for 10 minutes, at the `repl-backlog-size` the nodes hold now. The hold starts again when the size changes.
  - **The value:** enough for 75 seconds of writes at the highest write rate read in the hold, rounded up to a power of two, at least 16 MiB and at most 1 GiB. When 1 GiB covers less than 75 seconds, the proposal says how many it does cover.
  - **Room:** every node, primaries and replicas, needs room under `maxmemory` for the backlog to grow from the current size to the new one: a replica keeps its own backlog, at its own size, for after a failover. A node with no `maxmemory` is not judged, so nothing is proposed. The backlog fills only as writes arrive, so this is the most it can take.
  - **Sends:** `CONFIG SET repl-backlog-size <bytes>`. The new size applies at once and keeps what the backlog holds.
- **Active defragmentation.** After many deletes or expiries, jemalloc keeps pages that each hold a few live allocations: the node's memory stays where it was at its peak while its data shrinks. `MEMORY PURGE` does not help, as it only returns pages that are empty. Active defrag moves live data into fewer pages and gives the rest back. It is off by default. Checked on Valkey 9.2.2: a node holding 246 MB of data in 1124 MB went to 341 MB within 15 seconds of `activedefrag yes`, and defrag stopped by itself; under a read load, throughput fell by about a quarter while it ran.
  - **Detects:** a node that BetterDB reads (the connection's own node, the primaries the fan-out reads, and the nodes registered as connections of their own) whose `INFO memory` shows the jemalloc allocator with `allocator_frag_ratio` at 1.5 or more and `allocator_frag_bytes` at 256 MiB or more, on every read for 30 minutes. A read under either starts over; a node not read for 10 minutes holds nothing. The allocator's own figures are used, not `mem_fragmentation_ratio`, which also counts memory the allocator does not own.
  - **The value:** `activedefrag yes`, only when every node reads `no` and runs jemalloc: the server refuses the setting otherwise. When a node already has it on and is still fragmented, defrag cannot keep up, which its CPU bounds (`active-defrag-cycle-*`) decide; nothing is proposed. The other `active-defrag-*` settings stay as they are. While a CPU or load check of the cluster is at CRITICAL (a load level held at critical, or a CRITICAL `load_saturation` or absolute `cpu_utilization` event in the last 10 minutes), it waits. A server built with a system jemalloc reports jemalloc but refuses the setting ("Active defragmentation cannot be enabled"); after such a refusal, it is not proposed again on the cluster for 30 days.
  - **Sends:** `CONFIG SET activedefrag yes`. Nodes that are not fragmented do nothing; a fragmented one uses up to a quarter of a CPU while defrag runs, and stops once less than 100 MB is fragmented. Turning it off again does not undo what it gave back.
- **Sends, stops and verifies** like [Apply a recommended config change](#apply-a-recommended-config-change): node by node, primaries first, reading each node before and after, stopping at the first refusal or at a node whose limit is no longer the one proposed, recording a node that does not answer as **maybe sent**, with the same **Also run CONFIG REWRITE** box. Values are compared as the server reports them, in bytes. A run that stops part way leaves the nodes with different limits: revert it within 24 hours, or set them alike by hand.
- **Stops it:** the event's cause is gone, a node's limit changed since the proposal, the nodes of the cluster changed, the formula now gives another value (for example a larger reply since), or a node no longer has the room for the replica buffers or the backlog. For the replica buffers and the backlog it waits while the pressure has come back for less than 10 minutes.
- **After it ran:** the same limit is not proposed again for 24 hours, whether the raise succeeded or failed, so the buffers can settle on the next full sync. The other limits are not held back by it.
- **Revert:** within 24 hours, like a config change, back to the limit each node had.
- **Stop proposing this.** Rejecting a proposal offers to stop proposing that limit on this cluster, listed in the Settings tab like the drift parameters.
- **Install flag:** `BETTERDB_CONFIG_ACTIONS=true`, the same as config changes. It needs a signed-in admin.
- **Highest mode:** Approve. A raised limit never runs on Auto: it spends memory on every node, so an admin decides each one.
- **On a connection an operator runs,** **Also run CONFIG REWRITE** is not offered, and a raise never rewrites the config file, as for config changes.

### Fix drift the Valkey operator reports

For a Valkey run by the [hyperspike valkey-operator](https://github.com/hyperspike/valkey-operator) v0.5.3 or later, which reports config drift in its `Valkey` resource (`status.configDrift`). BetterDB reads that list and offers two fixes for each drifted directive:

- **Add it to the resource.** Sets the directive to the drifted value in `spec.extraConfig`. The operator then sets it on **every** node, not only the drifted one, and keeps it when pods restart. When the drifted nodes hold different values, you pick one at approval.
- **Set the node back.** `CONFIG SET <directive> <expected>` on the drifted node only, the value the operator expects. The resource is left as it is.

It is off by default. On a connection not marked as managed (step 2 below), BetterDB never reads or patches a `Valkey` resource, the Actions page shows no operator drift, and every other kind works as before. The one call it makes to the Kubernetes API without this is listing pods and endpoint slices for [their memory limit](install/kubernetes.md#memory-limits-of-the-monitored-pods), which the chart allows by default. With steps 1 and 2 done but not step 3, BetterDB shows the drift and the proposed fixes, and nothing can be approved. Marking a connection also changes [Apply a recommended config change](#apply-a-recommended-config-change) and [Raise a limit a detector names](#raise-a-limit-a-detector-names) on it: they no longer offer CONFIG REWRITE, and they say the operator may set the value back.

Setting it up:

1. Run BetterDB in the same Kubernetes cluster, installed with its Helm chart and `hyperspikeOperator.enabled=true`, listing each resource in `hyperspikeOperator.valkeys` (namespace and name), and `BETTERDB_CONFIG_ACTIONS=true` in `extraEnv`. It also needs durable storage: the chart defaults to `storage.type=memory`, which holds every kind at Recommend, so set `storage.type=postgres` with `storage.url` (or `storage.existingSecret`). The chart gives BetterDB's ServiceAccount `get` and `patch` on those resources, by name. The only other access it gives is `list` on pods and endpoint slices, for [their memory limit](install/kubernetes.md#memory-limits-of-the-monitored-pods), unless `podMemoryLimits.enabled=false`. BetterDB uses its own ServiceAccount and never accepts a kubeconfig or token.
2. On the Actions page, **Settings**, mark the connection as managed by the hyperspike valkey-operator, with the namespace, the resource name and the operator's drift check interval (its `nodeStatusRefresh`, 5 minutes by default; BetterDB cannot read it).
3. In the same tab, switch **Fix drift the Valkey operator reports** from Recommend, the default, to Approve. In Recommend the fixes are shown but cannot be approved.

What it does:

- **Reads** the resource with `GET` every time the Actions page is open and on each proposal tick (the Role has no `watch`). The inbox shows each drifted pod, the node it runs (matched by the cluster node id the operator reports in `status.nodes`; a pod that cannot be matched is shown as **unmapped**), the expected and live value, and links to BetterDB's own drift proposal for the same parameter. A missing resource, a permission error, an API that does not answer, BetterDB not running in a pod, and an operator that does not report drift are each shown as such, never as "no drift". The operator only checks the directives it applies live, so an empty list does not mean nothing else differs.
- **Offers fixes only** for directives BetterDB already allows in drift fixes and the operator applies live: the slowlog and latency thresholds and the encoding sizes. `maxmemory`, `maxmemory-policy`, `maxclients` and everything else are shown read only, as is drift the operator could not set back (`declared`). A directive that `extraConfig` already sets under another name (such as `commandlog-slow-execution-max-len` for `slowlog-max-len`) is shown read only too. A proposal is replaced by a new one when `extraConfig`, the cluster's nodes, the tool that manages the resource, or what applying it does (live or a restart, which depends on the operator release) changes.
- **The approval** shows the exact diff, every node it reaches, and whether it **applies live** or **restarts pods**. BetterDB knows which directives apply live for valkey-operator v0.5.0 to v0.5.4; for any other release it says **may restart pods**. When Argo CD, Flux, Helm or `kubectl apply` manages the resource, a direct patch may be put back: the card defaults to **Copy diff**, and patching needs **Patch the resource anyway**. If that tool puts the resource back and removes a line BetterDB added, the operator restarts every pod. BetterDB checks for them again at approval and when the run starts.
- **Runs** (add to the resource): reads the resource again and stops, without patching, when `extraConfig` or the drift changed since the approval, or when a node joined or left the cluster since the proposal (including between that check and its own read of the nodes); it is proposed again for a new approval. It also reads the drifted nodes and stops when they no longer hold the drifted value. When the change should apply live, it reads each node's `run_id` first and patches nothing if one cannot be read. Right before the patch it reads the resource once more and sends a JSON merge patch of only `spec.extraConfig` with that `resourceVersion`, so a status write by the operator in between does not make it fail; a change to `extraConfig` in that read stops it as above. A `409 Conflict` that still happens ends the action as failed and is not retried. When the answer to the patch is lost (a timeout or a server error), BetterDB reads the resource again for up to about 15 seconds: if the new `extraConfig` is there, the run goes on; if not, the action ends saying the patch may have been applied, with **Revert** offered. It never records a lost answer as nothing changed. The editor keeps every other byte of `extraConfig` (comments, order, blank lines, other directives), edits the last line that sets the directive, and refuses an edit it cannot make safely: a line that uses another name for the directive, a form the operator does not apply live, or a value that is not one word of letters, digits and `. _ : + -`.
- **Verifies** (add to the resource) within 2 minutes: `ConfigApplied` is `True` for the patched generation, every node reads back the value, the drift entry is gone, and no node restarted (its `run_id` is unchanged). It reads the node list again on each check and follows each node by its cluster node id, so a pod that comes back with a new IP is still checked. When the operator release restarts pods, or may restart them, a restart during the check is not a failure; the check still ends after 2 minutes, so a rolling restart of a large cluster (more than about 9 pods at some 13 seconds each) may end unverified although it completes. When `ConfigApplied` is `False` because of another line of `extraConfig` while this value is on every node and the drift is gone, the action succeeds with a warning. Each node's result is recorded, also when it times out. The action keeps the approver, the diff, the `resourceVersion` before and after, and each node's value before and after.
- **Set the node back** sends `CONFIG SET` to the one node, reads the value back on it, and ends there. The operator's drift entry clears at its next drift check; BetterDB reads the node before it proposes, so it does not propose the fix again meanwhile.
- **Revert** creates a new action. Undoing an add sets the line to the value `extraConfig` had before, or to the value the operator expects when the line was new; the line is kept rather than removed, since removing a line restarts every pod. It runs only while `extraConfig` is still exactly what the patch left, and expires otherwise. Since it undoes BetterDB's own patch, a deployment tool that appeared since does not block it. A new operator release that changes whether setting it back applies live does: the revert is approved as soon as it is asked for, so it never restarts pods without saying so. Change the line in the Valkey resource yourself then. Undoing a node set back sets that node to the value it had before, and the operator reports the drift again.
- **What it stores:** each action keeps the whole `spec.extraConfig` text before and after the change, and its diff. Everyone who can see Actions can read them, read-only members included. Keep passwords such as `requirepass` or `masterauth` out of `extraConfig`; the operator takes the password from its Secret.
- **Install flag:** `BETTERDB_CONFIG_ACTIONS=true`. It needs a signed-in admin, and cluster mode.
- **Highest mode:** Approve. Neither fix runs on Auto: an admin decides each one.

## Not handled

Some events in [Anomaly Detection](anomaly-detection.md) name a fix that changes the database, and Actions does not propose it, on purpose. The events still say what to do. This list covers the ones whose fix you might expect here; an event that names no command is not listed. The CLI page refuses these commands unless `BETTERDB_UNSAFE_CLI=true` is set. On a connection through an agent, the agent must allow them as well (`--unsafe-cli true`, or `BETTERDB_UNSAFE_CLI=true` in its environment), a read-only agent refuses them whatever is set, and an agent never sends `CONFIG SET`: it runs every `CONFIG` command as `CONFIG GET`. On a self-hosted install with sign-in, a workspace member with read-only access cannot send them either.

- **ACL drift.** The `acl_drift` event reports nodes whose ACL rules differ, or a node whose rules changed. Actions never proposes `ACL LOAD` or `ACL SETUSER`: which rules are right is a security decision, and when two nodes differ BetterDB cannot be sure which one is behind, even where the event calls one of them lagging. BetterDB reads each node's rules with `ACL LIST`, which includes password hashes, except through a read-only agent, which redacts them first. The drift check keeps only a digest of them; the config-change webhooks keep the rule lines in memory to notice when a user's rules change (see [Minimum ACL](minimum-acl.md#acl-auditing)).
- **`maxmemory`.** The `memory_overhead` event names the largest part of the memory overhead when the server reports a breakdown, suggests how to shrink it (such as a smaller `repl-backlog-size`, a tighter `client-output-buffer-limit` or `SCRIPT FLUSH`), and suggests raising `maxmemory`. Actions proposes none of these. BetterDB sees the host's total memory, but not what else runs there or the limits of its container, and a wrong `maxmemory` makes writes fail with OOM errors (with the default `noeviction` policy), evicts keys, or gets the server killed.
- **Sentinel endpoint drift.** Apart from [retrying a failed snapshot](#retry-a-failed-snapshot), Actions does not cover Sentinel or primary-and-replica setups without cluster mode. The `sentinel_endpoint_drift` event gives the fix for each case: set `replica-announce-ip`, or announce by hostname, consistently across the group when Sentinel records a node by IP, announce the primary by hostname when replicas point at it by IP, or point a replica that follows itself at the real primary with `REPLICAOF`. Each case ends with reconciling the Sentinel config. Actions sends Sentinel nothing; what BetterDB reads from it is listed under [Minimum ACL](minimum-acl.md#sentinel).
- **A live split brain.** A primary that was cut off and still owns slots that another node took over at a higher `configEpoch`. No single read shows it: one node's `CLUSTER NODES` or `CLUSTER SHARDS` never lists a slot under two primaries. On Valkey 9.2 it heals itself within a second of the stale primary hearing from the cluster again, whatever `cluster-allow-replica-migration` says, and the writes it took since the split are dropped by the resync. `CLUSTER REPLICATE` is refused on a primary that owns slots, and every other way to demote it needs `FLUSHALL`, so Actions proposes nothing. What it leaves behind when it does not heal, an empty primary in the owner's shard, is [demoted](#demote-an-empty-primary).
- **Endpoint collisions and loopback addresses.** When `ghost_membership` reports two live node ids on one address, the event's fix is to pin each of those nodes' address with `cluster-announce-ip` and restart the node that discovered the wrong address. For a node announcing a loopback address, it is to set its `cluster-announce-ip` to its routable address and restart it. `cluster-announce-ip` is set per node on purpose, which Actions never changes, and choosing which node to restart needs the host's own view. `CLUSTER FORGET` would remove a live node here, so Actions does not propose it either.

- **AOF write errors, and writes refused for a failed snapshot without a retry.** A failed AOF write also refuses writes with `MISCONF`, but the server retries the write by itself every second, so Actions proposes nothing for it. Actions never turns `stop-writes-on-bgsave-error` off or empties `save` to let writes in: both leave the data without a snapshot that succeeds.

Other config parameters with side effects are covered under **Never touched** in [Apply a recommended config change](#apply-a-recommended-config-change).

## Safety rules

Every approval, and every attempt to run an approved action, checks on fresh reads:

- the kind's mode and the connection's support;
- that the problem is still there (a proposal whose problem is gone expires, and a problem a fresh check already finds gone is not proposed);
- that no other action, generic or slot move, holds a node this action touches;
- that no slot move is proposed or running on those nodes;
- for config changes, that `CLUSTER INFO` reports `cluster_state:ok` and every node of the cluster can be reached.

A check that can't be read counts as failed. An approved action that is still blocked 10 minutes after its approval ends **Blocked**; one whose checks pass runs, however long it waited. A proposal that nobody decides on within 7 days expires. A rejected proposal is not proposed again for 7 days, nor is a newer proposal that replaces it (for a stuck migration: the same node with any of the same jobs; for a config drift fix: the same parameter on the same nodes, whatever values they hold; another node drifting on that parameter is proposed). A change that was reverted counts as rejected for 7 days from the end of its revert.

When the API is stopped (SIGTERM), it starts no new action and waits up to 8 seconds for the one it is running to end and be recorded; a snapshot retry stops watching its snapshot then, as it does after 2 minutes. A run still going after that is ended by recovery after the restart, as before.

Right before it sends a cancel, BetterDB reads the node's migrations once more and sends nothing if the stuck job finished, moves again, or the node became the source of another migration. It also sends nothing unless its detector positively holds the job as stuck; right after an API restart the detector has only the stored event to go on, which does not count: the action waits until two reads of the job show it has not moved. The command goes out straight after that read, with only the connection to the node in between; a migration that starts on the node in that moment is the one thing BetterDB cannot see.

Before each command goes out, BetterDB records that it is sending it, so an instance that stops before the answer still leaves that node marked **maybe sent**. BetterDB never retries a command, and never runs two actions on the same node at once, across API instances that share a database. If an API instance stops in the middle of an action, another one finishes the record once the action has made no progress for 5 minutes, without sending anything. The action ends **Done** only when a command is recorded as having gone out (it was answered, or it got no answer, which shows as **maybe sent**) and a fresh read shows the change in place: the stuck jobs are gone, or every node has the new value. Otherwise it ends **Failed**, including when the read fails or nothing was recorded as sent.

## Requirements

| | Cancel a stuck slot migration | Forget a ghost node | Clear stale slot flags on a replica | Demote an empty primary | Retry a failed snapshot | Apply a recommended config change | Raise a limit a detector names | Fix drift the Valkey operator reports |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Install flag | `BETTERDB_SLOT_MIGRATION=true` | `BETTERDB_TOPOLOGY_ACTIONS=true` | `BETTERDB_TOPOLOGY_ACTIONS=true` | `BETTERDB_TOPOLOGY_ACTIONS=true` | `BETTERDB_PERSISTENCE_ACTIONS=true` | `BETTERDB_CONFIG_ACTIONS=true` | `BETTERDB_CONFIG_ACTIONS=true` | `BETTERDB_CONFIG_ACTIONS=true` |
| Storage | sqlite, turso or postgres | sqlite, turso or postgres | sqlite, turso or postgres | sqlite, turso or postgres | sqlite, turso or postgres | sqlite, turso or postgres | sqlite, turso or postgres | sqlite, turso or postgres |
| Sign-in | Not needed (needed in cloud mode, and for Auto) | Needed | Needed | Needed | Needed | Needed | Needed | Needed |
| Server | Valkey 9.0+ cluster | A Valkey or Redis cluster that does not use Raft | A Valkey 8.0+ cluster that does not use Raft | A Valkey or Redis 7.0+ cluster that does not use Raft | Valkey or Redis, standalone or cluster | A cluster of three nodes or more, Valkey or Redis 7.0+, every node on the same version | A cluster of three nodes or more, every node on the same version | A cluster run by the hyperspike valkey-operator v0.5.3+, with BetterDB in the same Kubernetes cluster |
| Auto | `BETTERDB_ACTIONS_AUTO=true`, an Enterprise licence, and an admin signed in to the web app to turn it on | The same | The same | The same | The same | The same | Never: it stops at Approve | Never: it stops at Approve |
| ACL | [`+cluster\|cancelslotmigrations`](minimum-acl.md#actions-cancel-a-stuck-slot-migration) | [`+cluster\|forget`, `+cluster\|nodes`, `+config\|get`](minimum-acl.md#actions-forget-a-ghost-node) | [`+cluster\|setslot`, `+cluster\|nodes`, `+info`](minimum-acl.md#actions-clear-stale-slot-flags-on-a-replica) | [`+cluster\|replicate`, `+cluster\|nodes`, `+cluster\|shards`, `+info`](minimum-acl.md#actions-demote-an-empty-primary) | [`+bgsave`, `+config\|get`, `+info`](minimum-acl.md#actions-retry-a-failed-snapshot) | [`+config\|get`, `+config\|set`, `+config\|rewrite`, `+info`](minimum-acl.md#actions-apply-a-recommended-config-change) | [The same, with `+info` for memory](minimum-acl.md#actions-raise-a-limit-a-detector-names) | [`+config\|get`, `+config\|set`, `+info`](minimum-acl.md#actions-fix-drift-the-valkey-operator-reports) |
| Kubernetes | Not needed | Not needed | Not needed | Not needed | Not needed | Not needed | Not needed | `get` and `patch` on the named `valkeys`, from the Helm chart's `hyperspikeOperator` values |

An approved action that has not started can be cancelled with **Cancel this action** on its card. It ends **Rejected**, and like a rejected proposal it is not proposed again for 7 days. An action that is already running cannot be cancelled.

Changing a mode, approving, rejecting and reverting need an admin, in cloud workspaces as well. An install without sign-in keeps the anonymous workflow described above.

A revert does not depend on the kind's mode: a change that already ran can be undone after the kind is lowered to Recommend or Observe. The other checks, such as the install flag, still apply to it.

A mode can always be lowered. Support only limits how far it can be raised, so a kind can go from Approve to Recommend while a temporary limit holds it at Observe.

With `STORAGE_TYPE=memory`, or on a connection through a read-only agent, a kind stops at Recommend; on a read-only agent, forgetting a ghost node stops at Observe. On a managed service, on a cluster that uses Raft (for forgetting a ghost node), or when the server or ACL does not allow the command, it stops at Observe. After a refused command BetterDB tries again 10 minutes later, so a fixed ACL is picked up without a restart.

## Activity log

Each approval, rejection, revert and mode change is recorded with who made it, including refused requests with their status code. An approval Auto made is recorded as `action.approve` by `system:actions`, with `startedBy: auto`, and a drop from Auto as `action.mode` by the same actor. Stopping proposals for a parameter is recorded as `action.ignore.add`, and proposing it again as `action.ignore.remove`. The runner records `action.start` and `action.end` with the system actor `system:actions`.

## API

All routes take the `x-connection-id` header. Changes need the admin role.

| Route | Body or query | Returns |
| --- | --- | --- |
| `GET /actions/kinds` | | Each kind with its mode, the modes you can pick, its support issues, its highest mode (`modeCeiling`), the Auto opt-in (`autoOptIn`) and drop (`autoDrop`), and what Auto is confirmed with: the connection name to type (`connectionName`) and the address it would be tied to (`connectionAddress`, `host:port`). On a node connection of a cluster, both are the cluster's seed connection's |
| `PUT /actions/kinds/:kind/mode` | `{ "mode": "observe" \| "recommend" \| "approve" \| "auto", "confirmName": "...", "confirmAddress": "host:port" }` (`confirmName` and `confirmAddress` only for Auto: the `connectionName` and `connectionAddress` from `GET /actions/kinds`) | The kind. Auto is checked in this order: `409` with `blockedBy` `mode_ceiling` for a kind that never runs on Auto; `409` with the kind's own support reason when its own support limits it; `409` `auto_flag_off` when the install flag is off; `402` when the licence does not include Auto; `409` `auto_no_sign_in` on an install without sign-in; `409` `no_sign_in` for a request that is not from a signed-in web session, such as an API token; then `400` for a `confirmName` or `confirmAddress` that does not match. `400` for an unknown mode. Slot moves are turned to Auto on the Cluster page, through `PUT /anomaly/placement/mode`. Through this route, Auto for slot moves answers `402` when the licence does not include placement Auto, `409` with `blockedBy` when placement support blocks it, and otherwise `400`, since this route does not pass the signed-in session on |
| `GET /actions/inbox` | `open` (`true` by default), `kind` (comma list), `cursor`, `limit` (up to 200) | `{ items, nextCursor, openCount }` |
| `GET /actions/:id` | | The action, with a fresh safety check while it is open |
| `PATCH /connections/:id/managed-by` | `{ "managedBy": { "kind": "hyperspike", "namespace": "...", "name": "...", "refreshSeconds": 300 } }`, or `{ "managedBy": null }` to clear it (`refreshSeconds` optional) | `{ success: true }`. Admin only. Names the Valkey resource the operator runs the connection with; set through a cluster member, it is stored on its seed connection. `400` for an invalid kind, namespace, name or interval |
| `GET /actions/operator-drift` | | The drift the operator reports on the connection's Valkey resource: `status`, `detail`, `entries`, `conditions`, `operatorVersion`, `reconciledBy` |
| `POST /actions/:id/approve` | `{ "persist": true \| false, "value": "...", "patchAnyway": true }` (`value` and `patchAnyway` for a drift fix on the Valkey resource) | The approved action. `403` with the blockers, `409` when it is not proposed or its problem is gone |
| `POST /actions/:id/reject` | `{ "reason": "...", "ignore": true }` (both optional; the reason up to 500 characters) | The rejected action. With `ignore`, the parameter of a config drift fix is no longer proposed on this cluster. `400` for a kind that offers no such choice |
| `POST /actions/:id/ignore` | | Stops proposing what a config drift fix changed, for example after a revert. `400` for a kind that offers no such choice |
| `GET /actions/ignores` | | What is no longer proposed on this cluster: `kind`, `key`, `label`, `createdAt`, `createdBy` |
| `DELETE /actions/ignores/:kind/:key` | | Lets BetterDB propose it again. `404` when it was not switched off |
| `POST /actions/:id/revert` | | `{ original, revert }`. `403` when the revert waits for a check, `409` when the action can't be reverted |

Action ids start with `act:`; encode the colon in URLs (`act%3A...`).

**MCP.** Agents read the same data through `@betterdb/mcp` 1.10.0 or later: `get_actions_inbox` (`GET /mcp/instance/:id/actions/inbox`), `get_action` (`GET /mcp/instance/:id/actions/:actionId`) and `get_action_kinds` (`GET /mcp/instance/:id/actions/kinds`). Emails are shown only to an admin's token. The tools are read-only: approving, rejecting and reverting stay in the web app and the `/actions` API.
