---
title: Actions
nav_order: 4.1
---

# Actions

BetterDB can propose changes to a database, and with your approval make them. The **Actions** page lists every change waiting for a decision, whichever part of BetterDB it comes from, and keeps a history of what was decided and what happened.

Actions need a Pro licence (the same feature as [Anomaly Detection](anomaly-detection.md)).

## Table of Contents

- [The inbox](#the-inbox)
- [Modes](#modes)
- [Kinds of action](#kinds-of-action)
  - [Slot move](#slot-move)
  - [Cancel a stuck slot migration](#cancel-a-stuck-slot-migration)
  - [Apply a recommended config change](#apply-a-recommended-config-change)
- [Safety rules](#safety-rules)
- [Requirements](#requirements)
- [Activity log](#activity-log)
- [API](#api)

## The inbox

The page has three tabs.

- **Inbox** lists open items, oldest first. It shows four sources:
  - generic actions (the two kinds below), which you approve or reject on this page;
  - slot moves proposed by placement, which you review on the Cluster page;
  - pending [cache proposals](ai-features.md), which you review on the Cache Proposals page;
  - open [scaling recommendations](scaling-recommendation), which you review on the Cluster page. BetterDB does not change the shard count, so there is nothing to approve; a snoozed recommendation is left out. A recommendation to add shards has the kind `scale_out`, one to remove a shard `scale_in`.

  A generic action shows the exact commands it will send, one per node, and the result of its safety checks. Approve opens a confirmation that repeats the commands and the number of nodes. Once approved, the card shows **Waiting to run**, then **Running** with each node's result as it arrives.
- **History** lists closed items, newest first, with a kind filter. Expand a row to see each node's result, the warnings, the message and every safety check that was run. A config change can be reverted from here.
- **Settings** sets the mode of each kind on this connection.

The sidebar shows the number of open items next to **Actions**. A link of the form `/actions?id=<action id>` opens the tab that holds that action.

## Modes

Each kind of action has its own mode on each connection.

| Mode | What happens |
| --- | --- |
| Observe | Nothing is proposed and nothing runs. Setting a kind to Observe expires its open proposals and any approved action that has not started. Reverts are kept. |
| Recommend | Proposals are stored and shown with their exact commands. Approving is refused. This is the default. |
| Approve | An admin can approve a proposal, and BetterDB then runs it within seconds. |
| Auto | Not available for the two kinds below yet. |

A connection can be limited to a lower mode than the one you pick, for example when the install flag is off or the connection runs on a managed service. The Settings tab says why. An action that is already approved or running is not stopped by a mode change.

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
- **Install flag:** `BETTERDB_SLOT_MIGRATION=true`.
- An install without sign-in may approve it, as it can already run the same command from a slot rebalance. The activity log records an anonymous actor with the request IP. In cloud mode, where workspace roles are not checked yet, it needs sign-in like the other kind.
- When the stuck jobs on a node change, the open proposal for that node is replaced by one for the new set. A proposal goes stale as soon as the detector sees one of its jobs making progress again, since the command would stop that job too.

### Apply a recommended config change

- **Detects:** a config hazard that BetterDB's own checks report as confirmed, for which a fix is listed in the product. Each fix names a parameter and the value to set on every node of a cluster.
- **No fix is listed in this release.** The first fix planned was `cluster-crc-enabled yes` for the cluster-bus CRC check (valkey#4201). That config is not in any released Valkey, and the open change in Valkey now makes the check always on with no config, so there is nothing to set. The kind is in place for the fixes that follow, and proposes nothing until then.
- **Sends:** for each node, primaries first, then replicas, in node id order: `CONFIG GET <parameter>`, then `CONFIG SET <parameter> <value>` if the value differs, then `CONFIG GET` again to read it back. A node already at the value is skipped.
- **Stops it:**
  - any safety check below;
  - a node that refuses the change, or does not read back the new value: BetterDB stops there and does not touch the remaining nodes;
  - a node that does not answer after the command was sent: BetterDB records it as **maybe sent**, never as done or failed, and stops.
- **Writes the config file** only when you tick **Also write it to the config file (CONFIG REWRITE)** on approval. A failed `CONFIG REWRITE` is a warning, not a failure. Without it the change is lost when a node restarts.
- **Verifies:** every node reads back the new value.
- **Revert:** within 24 hours of the end, the **Revert** button sets each node that was changed back to the value it had before. A node that may have been changed (the command was sent and got no answer, or the new value could not be read back) is included, and the confirmation lists it: the revert reads it first and sets it back only if it holds the new value.
- **When the nodes of the cluster change** after a proposal was made, that proposal goes stale and a new one for the current nodes replaces it. The revert is an action of its own, goes through the same checks, and can't itself be reverted.
- **Install flag:** `BETTERDB_CONFIG_ACTIONS=true`.
- It needs a signed-in admin. An install without sign-in can see the proposals but not approve them.

## Safety rules

Every approval, and every attempt to run an approved action, checks on fresh reads:

- the kind's mode and the connection's support;
- that the problem is still there (a proposal whose problem is gone expires, and a problem a fresh check already finds gone is not proposed);
- that no other action, generic or slot move, holds a node this action touches;
- that no slot move is proposed or running on those nodes;
- for config changes, that `CLUSTER INFO` reports `cluster_state:ok` and every node of the cluster can be reached.

A check that can't be read counts as failed. An approved action that is still blocked 10 minutes after its approval ends **Blocked**; one whose checks pass runs, however long it waited. A proposal that nobody decides on within 7 days expires. A rejected proposal is not proposed again for 7 days, nor is a newer proposal that replaces it (for a stuck migration: the same node with any of the same jobs).

Right before it sends a cancel, BetterDB reads the node's migrations once more and sends nothing if the stuck job finished, moves again, or the node became the source of another migration. It also sends nothing unless its detector positively holds the job as stuck; right after an API restart the detector has only the stored event to go on, which does not count: the action waits until two reads of the job show it has not moved. The command goes out straight after that read, with only the connection to the node in between; a migration that starts on the node in that moment is the one thing BetterDB cannot see.

Before each command goes out, BetterDB records that it is sending it, so an instance that stops before the answer still leaves that node marked **maybe sent**. BetterDB never retries a command, and never runs two actions on the same node at once, across API instances that share a database. If an API instance stops in the middle of an action, another one finishes the record once the action has made no progress for 5 minutes, without sending anything. The action ends **Done** only when a command is recorded as having gone out (it was answered, or it got no answer, which shows as **maybe sent**) and a fresh read shows the change in place: the stuck jobs are gone, or every node has the new value. Otherwise it ends **Failed**, including when the read fails or nothing was recorded as sent.

## Requirements

| | Cancel a stuck slot migration | Apply a recommended config change |
| --- | --- | --- |
| Install flag | `BETTERDB_SLOT_MIGRATION=true` | `BETTERDB_CONFIG_ACTIONS=true` |
| Storage | sqlite, turso or postgres | sqlite, turso or postgres |
| Sign-in | Not needed (needed in cloud mode) | Needed |
| Server | Valkey 9.0+ cluster | A cluster |
| ACL | [`+cluster\|cancelslotmigrations`](minimum-acl.md#actions-cancel-a-stuck-slot-migration) | [`+config\|set`, `+config\|rewrite`](minimum-acl.md#actions-apply-a-recommended-config-change) |

An approved action that has not started can be cancelled with **Cancel this action** on its card. It ends **Rejected**, and like a rejected proposal it is not proposed again for 7 days. An action that is already running cannot be cancelled.

Changing a mode, approving, rejecting and reverting need an admin, in cloud workspaces as well. An install without sign-in keeps the anonymous workflow described above.

A revert does not depend on the kind's mode: a change that already ran can be undone after the kind is lowered to Recommend or Observe. The other checks, such as the install flag, still apply to it.

A mode can always be lowered. Support only limits how far it can be raised, so a kind can go from Approve to Recommend while a temporary limit holds it at Observe.

With `STORAGE_TYPE=memory`, or on a connection through a read-only agent, a kind stops at Recommend. On a managed service, or when the server or ACL does not allow the command, it stops at Observe. After a refused command BetterDB tries again 10 minutes later, so a fixed ACL is picked up without a restart.

## Activity log

Each approval, rejection, revert and mode change is recorded with who made it, including refused requests with their status code. The runner records `action.start` and `action.end` with the system actor `system:actions`.

## API

All routes take the `x-connection-id` header. Changes need the admin role.

| Route | Body or query | Returns |
| --- | --- | --- |
| `GET /actions/kinds` | | Each kind with its mode, the modes you can pick, and its support issues |
| `PUT /actions/kinds/:kind/mode` | `{ "mode": "observe" \| "recommend" \| "approve" }` | The kind. `400` for an unknown mode or Auto, `409` with `blockedBy` when the connection does not allow it |
| `GET /actions/inbox` | `open` (`true` by default), `kind` (comma list), `cursor`, `limit` (up to 200) | `{ items, nextCursor, openCount }` |
| `GET /actions/:id` | | The action, with a fresh safety check while it is open |
| `POST /actions/:id/approve` | `{ "persist": true \| false }` | The approved action. `403` with the blockers, `409` when it is not proposed or its problem is gone |
| `POST /actions/:id/reject` | `{ "reason": "..." }` (optional, up to 500 characters) | The rejected action |
| `POST /actions/:id/revert` | | `{ original, revert }`. `403` when the revert waits for a check, `409` when the action can't be reverted |

Action ids start with `act:`; encode the colon in URLs (`act%3A...`).
