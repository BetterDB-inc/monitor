---
title: Outcomes
nav_order: 4.1
---

# Outcomes

The **Outcomes** page lists every change BetterDB made to a database and whether it helped. It covers five kinds of change:

- slot moves made by slot placement (see [Anomaly Detection](anomaly-detection.md#placement-modes))
- cache proposals that were applied or failed to apply
- bulk delete runs
- config changes and cancelled slot migrations from the [Actions page](actions.md)
- shard count changes that a [scaling recommendation](scaling-recommendation) asked for and that were made outside BetterDB, in either direction

The page stores nothing of its own. It reads the history each feature already keeps, each time it is opened.

## What the page shows

At the top are five counts for the period: changes made, improved, no change, worse or reverted, and not measured. The improved count also shows its share of the judged changes (improved, no change, worse and reverted). The counts can cover the selected connection or all connections.

Below is a table with one row per change, newest first. Each row shows when the change started, what it was, the measured result, the verdict and who approved it. The title links to the page of the feature that made the change.

You can filter by period (24 hours, 7, 30 or 90 days), by kind of change and by verdict. The filters are kept in the address, so a filtered view can be shared as a link.

Members see who approved a change by user ID only. Admins also see email addresses. Without sign-in, everyone sees them.

## Verdicts

| Verdict | Meaning |
| --- | --- |
| Improved | It was measured, and it helped as expected. |
| No change | It was measured, and it did not help enough. |
| Worse | It was measured, it made things worse, and it is still in place. |
| Reverted | It was undone, automatically or by hand. |
| Inconclusive | A measurement was attempted and could not be judged. |
| Failed | The change did not complete. |
| In progress | It is still running, or still inside its measurement window. |
| Not measured | It completed, and this kind of change has no measurement. |

## How each kind is measured

**Slot moves.** After a move, the monitor measures the hot shard's node CPU against the cluster median and compares it with the projection. The result shows the ratio before, the ratio measured and the projected ratio. A move that passed is improved. A move that succeeded before moves were verified has no stored measurement and is not measured, unless it was rolled back since, which makes it reverted. A move that dropped by less than the policy's tolerance is no change. A move judged worse is worse while it stays in place, and reverted once it is rolled back. A rollback that does not complete leaves it worse. A move rolled back by hand is reverted once the rollback is done, and worse if that rollback fails or is blocked, because some slots may already be back on the source. Moves that were rejected or expired before they started are not listed.

**Cache proposals.** A similarity threshold change on a semantic cache is evaluated 15 minutes after it is applied. The result shows the rate the evaluation compared: the uncertain hit rate, the distant hit rate, the near miss rate or the hit rate. An evaluation that found an improvement is improved, a degradation is worse, and anything in between is no change. Until an evaluation is recorded the change is in progress; after 60 minutes without one it is inconclusive. Tool TTL changes and invalidations are not measured. A proposal that failed to apply is failed. Pending, rejected and expired proposals are not listed.

**Bulk deletes.** A run is not measured. The result shows the keys deleted out of the keys matched. A cancelled or failed run is failed.

**Actions.** A config change, a raised limit and the cancel of a stuck slot migration are not measured. A config change that succeeded says on how many nodes it was set and that the values now match; a cancel says the stuck migration stopped. Neither is ever counted as improved. A forgotten ghost node is improved when BetterDB sent `CLUSTER FORGET` to at least one node and its own read right after found the id on no node; when every node had already forgotten it, or the run was finished after an interruption without that read, it is not measured. Cleared slot flags on a replica are improved when the run read the replica again right after and found none of the slots flagged; a run finished after an interruption is not measured. A demoted empty primary is improved when the run read the node again within a minute and its own line showed it a replica of the owner, in sync or still syncing; otherwise it is not measured. A retried snapshot is improved when the run read the snapshot succeed, and the result says how long after BetterDB first read the failed snapshot it succeeded, or on a replica, that it no longer stops on its primary's writes; a run that left the snapshot still running after 2 minutes is not measured; a run finished after an interruption is not measured, and a snapshot that failed again is failed. An action that is still running is in progress, one that failed is failed with its message, and one whose revert ran is reverted. A revert is not listed on its own, and proposals that were rejected or expired before they started are not listed. The title links to the action on the Actions page.

**Shard count changes.** When the number of slot-owning primaries grows while a scaling recommendation is open, BetterDB measures the cluster average of the rule that fired (CPU, or memory) for two hours once the slots have stayed put for an hour. The result shows the average before, the projected average (`before × shards before / shards after`) and the average measured. No rule firing in that window is improved, a rule still firing is no change, a higher average is worse, and a window that could not be covered, or a change that could not be judged within 7 days, is inconclusive. See [After the change](scaling-recommendation.md#after-the-change).

When the number of slot-owning primaries drops while a recommendation to remove a shard is open, BetterDB measures the same window. The load is meant to rise, so the verdict reads differently: a window in which no scale-out rule fires is improved, one in which a scale-out rule fires is worse, and a window that could not be covered, in which CPU or memory could not be read, or that could not be judged within 7 days, is inconclusive. See [Scale in](scaling-recommendation.md#scale-in).

## Licence

Each kind of change needs the licence feature of the page that makes it: slot moves and actions need Anomaly Detection, cache proposals need Cache Intelligence, bulk deletes need Bulk Delete, and shard count changes need Scaling Recommendation. A kind your licence does not include is not read, and the page says so. If one kind cannot be read, the page says why and still shows the others.

## API

Both endpoints are read-only.

### `GET /api/outcomes`

The changes of the connection given in the `x-connection-id` header, newest first.

| Query | Meaning |
| --- | --- |
| `from`, `to` | The period in milliseconds since the epoch, whole numbers. `to` defaults to now and `from` to 30 days before `to`. |
| `kind` | Comma-separated kinds: `slot_move`, `cache_threshold_adjust`, `cache_tool_ttl_adjust`, `cache_invalidate`, `bulk_delete`, `config_change`, `migration_cancel`, `node_forget`, `slot_state_reset`, `primary_demote`, `bgsave_retry`, `scale_out`, `scale_in`. |
| `range` | A period in milliseconds that ends now by the server's clock. Ignored when `from` or `to` is given. For the next page, send the `from` and `to` of the first response with the cursor and leave `range` out, so the period does not move between pages. |
| `verdict` | Comma-separated verdicts: `improved`, `no_change`, `worse`, `reverted`, `inconclusive`, `failed`, `pending`, `not_measured`. |
| `cursor` | The `nextCursor` of the previous page. |
| `limit` | Changes per page, 50 by default, at most 200. |

The answer has `items`, `nextCursor` (null on the last page), the period as `from` and `to`, and `sources`: one entry per kind of change with `available` (false when the licence lacks it), `truncated` and `error`.

### `GET /api/outcomes/summary`

Counts for the same period. `scope=connection` (the default) counts the connection in the `x-connection-id` header; `scope=all` counts every connection, one at a time, and needs no header. It accepts `from` and `to` as above. The answer has `total`, `byVerdict`, `byKind`, `judged`, `improvedShare` (null when nothing was judged), `connections` and `sources`.

A parameter given twice, a value that is not a whole number, an unknown kind, verdict or scope, or a malformed cursor is answered with `400`.

## Limits

- The default period is 30 days. A period can be at most 366 days long.
- Each kind of change returns at most 2,000 changes per connection for one request. When a kind reaches that, the page says it shows the most recent 2,000.
