---
title: Scaling Recommendation
nav_order: 4.2
---

# Scaling Recommendation

BetterDB tells you when a cluster needs more shards, how many, and why. It shows the load it measured and the load it expects after the change. It sends no write commands and changes nothing: you add the shards with your own tools, and BetterDB then measures whether the change helped.

It answers a different question from the features next to it:

| Feature | Question | Scope |
| --- | --- | --- |
| [Scaling Readiness](#related-pages) | How close is this node to a limit? | One connection |
| [Cache Size Simulator](cache-size-simulator) | What node type and shard count holds this dataset in a cloud service? | Memory only, a new deployment |
| Scaling recommendation | Does this cluster need a different shard count now? | One cluster, CPU and memory |

It also tells you when a cluster could run with one shard fewer. That is called [scale in](#scale-in). It is off by default and switched on per cluster.

- [Where it runs](#where-it-runs)
- [What BetterDB collects](#what-betterdb-collects)
- [When a recommendation is made](#when-a-recommendation-is-made)
- [What the recommendation says](#what-the-recommendation-says)
- [Lifetime](#lifetime)
- [After the change](#after-the-change)
- [Scale in](#scale-in)
- [Settings](#settings)
- [Tiers](#tiers)
- [API](#api)

## Where it runs

| Setup | Supported |
| --- | --- |
| Self-hosted cluster, direct connection | Yes |
| Managed cluster whose nodes the monitor can reach (ElastiCache, MemoryDB, Memorystore in the same network) | Yes |
| Redis cluster | Yes |
| A single primary with replicas, Sentinel | No: there is no shard count to change |
| ElastiCache Serverless | No: it hides its shards |
| Agent and OTLP connections | Not yet: the monitor cannot reach each primary |
| Cluster nodes registered one by one, with no seed connection | Not yet |

The section on the cluster page says why when a cluster is not supported. A cluster needs:

- `cluster_enabled:1`;
- a connection that reads the whole cluster: a seed connection with registered members, or a single connection whose discovery lists no other registered connection (the same rule the shard load uses);
- every slot-owning primary answering `INFO`. A minute in which one primary does not answer is not counted, neither as over the line nor as under it. A primary the cluster flags `fail` still counts as a shard while it owns slots, but it is not read, even if it answers `INFO`. Evaluation pauses until the cluster no longer flags it, or its slots fail over.

No install flag, sign-in or durable storage is needed. With `STORAGE_TYPE=memory` the history is lost on restart, and the section goes back to "Collecting data".

## What BetterDB collects

Once a minute BetterDB sends `INFO` to every slot-owning primary of each supported cluster and stores one row per primary in `cluster_node_load_samples`. Replicas are not read. Each row holds:

| Value | Source |
| --- | --- |
| CPU, as a fraction of one core since the previous minute, and which source it came from | See below |
| `used_memory`, `maxmemory`, `maxmemory_policy` | `INFO memory` |
| Evictions per second | Change of `evicted_keys` |
| Operations per second, connected clients | `INFO stats`, `INFO clients` |
| `io_threads_active` | `INFO server` |
| Event-loop busy fraction | `instantaneous_eventloop_duration_usec` × `instantaneous_eventloop_cycles_per_sec` |
| Command CPU of the primary's slots | The shard load, when per-slot stats are on |
| Slot count | Cluster discovery |

The rows are kept for 35 days on SQLite and PostgreSQL storage, and for 7 days with `STORAGE_TYPE=memory`, which holds them in memory; 7 days still covers the memory forecast. A shorter retention window, set in Settings or by `LOCAL_RETENTION_DAYS`, or the window of your BetterDB Cloud tier, applies when it is shorter. A 30-shard cluster holds about 1.5 million rows at 35 days.

### What CPU means

Each primary reports the best CPU signal it has, and the table of primaries shows which one:

| Order | Signal | Used when |
| --- | --- | --- |
| 1 | `used_active_time_main_thread` | Valkey 9.1 and later |
| 2 | `used_cpu_sys_main_thread` + `used_cpu_user_main_thread` | I/O threads off, and the fields are there (Linux; Redis 6.2 and later, every Valkey) |
| 3 | `used_cpu_sys` + `used_cpu_user` | I/O threads off, and the main-thread fields are missing |
| none | | I/O threads on, before Valkey 9.1 |

With I/O threads on, Valkey busy-waits, so CPU time reads near 100% while the node still has room. On those nodes the CPU rule does not run, and the section says why. Memory is still checked.

If fewer than half of the primaries report a CPU source, the CPU rule does not run.

## When a recommendation is made

The evaluation runs once a minute after collection and stores its result. The page, the actions inbox and the webhooks all read the stored result.

### The CPU rule

For each minute, over the primaries that report a CPU reading, BetterDB takes the cluster average and the busiest primary. The minute is over the line when the average is at least 70%, or when the busiest primary is at least 80% and the average at least 50%.

The rule holds when 90% of the covered minutes of the last 2 hours are over the line, and at least 80% of those 2 hours are covered.

### The memory rule

Memory applies only when every primary has `maxmemory_policy noeviction` and a `maxmemory` above 0. It uses `used_memory / maxmemory` with the same lines and window as CPU.

It also has an early warning: a straight line through the cluster's total `used_memory` over up to 7 days, once at least a day of data is stored. If the line reaches the total `maxmemory` within 7 days, the rule holds even when memory is under 70% today.

On a cluster with an eviction policy, memory never triggers: the cache is full by design. The page shows the eviction rate instead. On a cluster with no `maxmemory`, memory is left out and the page says so.

### Rebalance first

When the CPU rule holds only because one primary is busy (the busiest primary is over 80% and the cluster average is under 70%), and moving slots can spread the load, the result is **Rebalance first**, not a recommendation. The page points to the slot move plan of [slot placement](anomaly-detection.md#placement-modes).

Moving slots can help when slot placement can recommend moves on the cluster, the cluster is not a managed service, its servers can move slots, and the rebalance planner returns a plan for the busiest primary. Otherwise BetterDB recommends shards and notes that the load is uneven.

### A hot key or hash tag

With per-slot stats on, BetterDB takes away the CPU of the pinned slots of each primary over the line (a slot that carries 20% or more of its shard's CPU, the planner's own rule). If the CPU rule no longer holds without them, the result is **Key level**: more shards would not spread a single key or hash tag, so no recommendation is made. The page names the slots. When the primaries without a hot slot still meet the CPU rule on their own, the load is not one key: the recommendation stands, with a note that names the hot slots.

Without per-slot stats this check cannot run. The recommendation then says: "BetterDB could not check whether a single key or hash tag causes this load." When the server supports per-slot stats but they are off, the page says what they would add. Turn them on with `cluster-slot-stats-enabled yes`.

When per-slot stats are on but a minute has no usable per-slot reading (the load is settling after a restart, a slot move or a failover, or the poll missed it), or a read from slot placement does not answer in time, that minute holds. Right after the monitor starts, before the first per-slot reading, a server that supports per-slot stats holds too. The section keeps the previous result, and the recommendation does not change: none opens, its target does not rise, no `scale.recommended` webhook is sent, it does not clear, and the 24-hour clear clock neither runs nor restarts. A held minute still follows the shard count: a recommendation is marked acted on when the count moves the recommended way (up for scale out, down for scale in), a change being measured is judged, and a snooze that ran out ends.

A hold lasts at most 10 minutes. After that, BetterDB evaluates as if per-slot stats were off, with the note that it could not check for a hot key or hash tag, until the per-slot reading or the placement read is back.

This check applies to the CPU rule only.

### Result states

| State | Meaning |
| --- | --- |
| Not supported | A requirement above is not met. The page names it. |
| Collecting data | The window is not covered yet. The page says how long is left. |
| No change needed | No rule holds. |
| Rebalance first | Move slots before adding shards. |
| Key level | A single key or hash tag explains the load. |
| Recommended | A recommendation is open. |

## What the recommendation says

With `N` shards now and a 50% target, the target shard count is `ceil(N × average / 0.50)`, for CPU and for memory, using the forecast value 7 days ahead when the memory early warning fired. The target is the larger of the two, at least `N + 1` and at most `2N`. When the load needs more than double, the page says so and shows the uncapped number.

Each recommendation carries:

- the direction and the current and target shard counts, for example "Add 2 shards (3 to 5)";
- the rule that fired and the measured average and busiest primary over the window;
- the projected cluster average after the change, `average × N / target`, for CPU and memory, and with per-slot stats the command CPU per shard;
- the CPU source of each primary, in the table of primaries;
- notes: uneven load, hot key check skipped, memory left out, cap applied;
- context: evictions per second, operations per second, clients and event-loop busy fraction.

The projection assumes the load spreads evenly across shards. CPU that is not command execution (replication, persistence, client handling) does not shrink with more shards. Only primaries are read, so a cluster that serves reads from replicas may need more replicas rather than more shards.

The text names no node types, prices or provider steps. Use the [Cache Size Simulator](cache-size-simulator) for sizing.

The line "No other shard has room for this load" that slot placement shows for a hot shard (`cluster_hot`) is not a capacity test: it only means the other shards cannot take a quarter of that shard's load. It now points to this section.

## Lifetime

A cluster has at most one open recommendation in each direction.

- **Open.** Created when the state first becomes Recommended, from a window whose latest complete minute is current. The same holds for raising the target and ending a snooze. It is listed in the [actions inbox](actions.md#the-inbox) as a read-only item that links to the cluster page, and the `scale.recommended` webhook fires.
- **Updated in place.** The target, evidence and notes follow the load. Each change of target is kept in the recommendation's history (the first and the 50 most recent). When the target rises above the highest target the recommendation has had, `scale.recommended` fires again, so a target that swings back and forth does not send it each time.
- **Cleared.** After 24 hours of measured minutes under the line. A minute is measured when every primary answered in it, and a rule can be read in it: every primary has a CPU reading, or the memory rule applies and every primary's used memory could be read. When the memory rule applies but a primary's used memory could not be read, the minute counts as measured only if the available readings prove that a cluster-wide memory threshold was crossed, or if every primary's CPU was read and the CPU rule is over the line. In **Rebalance first** and **Key level**, such a measured minute can still add to the clear clock. Only one-minute steps count, so a gap of two minutes or more adds nothing. A minute over the line restarts the 24 hours, so a load that comes back keeps the same recommendation while the window fills again. In Rebalance first and Key level a minute over the line counts as under it, since more shards would not fix that load. Time that was not measured counts neither way: while the monitor is down, while it cannot connect, or while a primary does not answer, the 24 hours neither run nor restart. A cleared recommendation stays in the history, and `scale.recommendation_cleared` fires.
- **Snoozed.** An admin can snooze a recommendation for 7 or 30 days, with an optional note. It keeps updating, shows as snoozed, leaves the inbox and sends no webhook. The snooze ends early when the target moves past the target it had when it was snoozed: above it for a recommendation to add shards, below it for one to remove a shard.
- **Acted on.** See below.

There is no expiry and no reject.

## After the change

While a recommendation is open or snoozed, BetterDB watches the number of slot-owning primaries. A recommendation to add shards is marked acted on when the count rises above the highest count seen while it is open, and one to [remove a shard](#scale-in) when the count falls below the lowest count seen. A higher count that stays for an hour raises that lowest count. Those are the counts before and after. When the recommendation is open, `scale.recommendation_cleared` fires with `reason: acted_on`. A snoozed recommendation is marked acted on and sends no webhook. A primary drained to no slots and then refilled on a replacement node is not a shard added, and a primary that appears briefly and then leaves is not a shard removed.

BetterDB then measures:

- **Before:** the averages the recommendation was last made on, from its stored evidence. When that has no value, the window averages at the moment the count changed.
- **After:** a window of the configured length, two hours by default, that starts once the slot-owning primaries and their slot ownership have not changed for an hour, so no slot migration is moving them.

For a recommendation to add shards, the verdict is **improved** when no rule fires in the after window, **no change** when a rule still fires, **worse** when the average of the rule that fired rose, and **inconclusive** when the after window was not covered, when the rule that fired could not be read in it (for example no CPU reading for most of that window), or when the change could not be judged within 7 days, for example because the shard count kept changing or a primary stayed down. For a recommendation made on the memory forecast, the forecast is fitted again at the end of the after window: improved only if it no longer reaches the limit. Until then it is **in progress**. No new recommendation to add shards opens while that change is being measured. A recommendation to remove a shard can still be waiting on its own measurement, and that does not stop one to add shards from opening. One to remove a shard does not open while one to add shards is open, snoozed, or being measured.

Each acted-on recommendation is listed on the [Outcomes](outcomes) page. The entry says that the change was recommended by BetterDB and made outside it.

## Scale in

When the **Scale in** setting is on, BetterDB also checks whether the cluster can run with one shard fewer. It is off by default, and it is set per cluster in the settings of the section.

Scale in needs 14 days of samples. With `STORAGE_TYPE=memory` BetterDB keeps 7 days, so scale in cannot be evaluated there, and the section says so. Use SQLite or PostgreSQL storage. Scale in needs 14 complete UTC days of history, and with the part of today that takes up to 15 days of samples. So the same holds when the retention window is under 15 days (`LOCAL_RETENTION_DAYS` or the retention setting, or the window of your BetterDB Cloud tier): the section says "Scale in needs 14 complete days of history, which takes up to 15 days of samples. This installation keeps N days."

### When one shard fewer is recommended

BetterDB sums the stored series into hours: for each hour, the mean over its complete minutes of the cluster average and of the busiest primary, for CPU and for memory, using only complete minutes in which every primary reports the measure. The 14 days are the 14 most recent complete UTC days. The current UTC day is not one of them, but its complete hours count for the load rules. So scale in needs 14 complete UTC days of samples plus the part of today that has passed.

One shard fewer is recommended when all of these hold:

- **History.** At least 80% of the minutes of each of the 14 complete UTC days are covered. Until then the section shows the time left, which ends at a UTC midnight. When no minute of the last two hours has a reading from every primary, it says so instead.
- **Load.** On every one of the 14 days, its busiest hour included, the cluster average is at most 40% and the busiest primary at most 60%, for CPU and for memory. BetterDB checks this on the highest hourly values of the 14 days: the hour with the highest cluster average, and the hour with the busiest primary.
- **CPU can be read.** Every primary reports CPU now (see [What CPU means](#what-cpu-means)), and each of the 14 days has a CPU reading for at least 80% of its minutes. If CPU cannot be read, BetterDB does not recommend removing a shard. Memory needs a reading for 80% of the minutes of each day too; a primary without `maxmemory` for part of a day leaves memory unread.
- **No eviction policy.** Every primary has `maxmemory_policy noeviction` and a `maxmemory` above 0. A cache that evicts is full by design, so the memory check cannot be judged, and fewer shards would mean a smaller cache and a lower hit rate. On a cluster with an eviction policy BetterDB never recommends removing a shard.
- **Projection.** The cluster average at the busiest hour, spread over one shard fewer (`average × N / (N − 1)`), stays under the target after scaling (50% by default), for CPU and for memory. The load after the change must also stay under this cluster's own scale-out lines: the average line, and the busiest-primary line with its average floor. The busiest primary is its highest hourly value spread the same way. So a cluster with low scale-out lines is not offered a removal that scale out would undo.
- **Memory fits.** For every primary, the free memory (`maxmemory − used_memory`) on the other primaries is at least 1.5 times the memory it uses. BetterDB does not know which shard you will remove, so it tries each one and shows the tightest.
- **Floor.** One shard fewer is not below the floor: 3 shards on a self-managed cluster, the open-source minimum for failover, and 1 on ElastiCache and MemoryDB. Other managed services use 3. The provider is read from the host name, as the monitor's pre-flight check does.
- **No recent scale out.** The shard count did not grow in the last 14 days, in the stored series or in a recommendation to add shards that was acted on.
- **No recent scale in.** The shard count did not go down in the last 14 days, in the stored series or in a recommendation to remove a shard that was acted on. The days before a removal were measured with more shards, so they do not show what one more removal would do.
- **Scale out first.** No recommendation to add shards is open, snoozed or being measured, and scale out is not recommended now.

The recommendation is always one shard at a time: "Remove 1 shard (5 to 4)". When it is not offered while scale in is on, the section lists each rule that does not hold.

### What it says

The section shows the rule, the CPU and memory averages and busiest hour across the evaluated hours, including complete hours today and the rolling hour while a recommendation is open, the projected average after removing one shard, and the memory check: the tightest primary, the free memory on the others, and 1.5 times its data. With scale in on, the section also lists each rule that does not hold, even while a recommendation is open, with the time of the last increase or decrease of the shard count.

### Lifetime of a scale-in recommendation

It works as for scale out, mirrored:

- **Open** when one shard fewer is first recommended. It is listed in the actions inbox with the kind `scale_in`, and `scale.recommended` fires with `direction: in`.
- **Cleared at once** on a measured minute in which removing a shard is no longer safe: the load is over the lines, the projection reaches the target, the data no longer fits, or an eviction policy appears. A missing `maxmemory` or unreadable current `used_memory` on any primary also clears it, even on an unmeasured or held minute when the current primary readings establish the problem. A missing historical reading instead reduces history coverage. `scale.recommendation_cleared` fires with `reason: conditions_changed`. While a recommendation is open, the load and projection checks also read the last 60 minutes as one more hour. That summary, like any hour, counts for CPU or memory only when 48 of its minutes have a reading for it, so an hour with a few measured minutes cannot be the busiest hour. For example, the check might detect a large sustained rise in about 15 minutes and a smaller one in about 40 minutes. A rise just above the threshold can take closer to an hour, and a burst of a minute or two generally does not clear the recommendation. Opening a recommendation reads complete hours only. The load checks run even while the history is not ready.
- **No reopening for a while.** After a clear with `reason: conditions_changed`, no scale-in recommendation opens again, even when the complete hours pass. The wait is 14 days when the load or the projection caused the clear, the same wait a busy complete hour causes, and 24 hours when only the memory fit, an eviction policy or a missing `maxmemory` did. The section names the time it ends. The clear reason and its causes are stored with the record, so this holds across a restart and with a second monitor.
- **Cleared** after 24 hours of measured minutes in which one shard fewer is not recommended for any other reason, for example a recent scale out. A minute in which it is recommended again restarts the 24 hours. `scale.recommendation_cleared` fires.
- **Scale out wins.** When scale out is recommended, an open scale-in recommendation clears at once, with `reason: scale_out`. A cluster never has both open.
- **Snoozed** for 7 or 30 days, as for scale out. A scale-in snooze ends early when the target shard count falls below the target it had when it was snoozed, and it ends when its days run out or the recommendation closes. A snoozed recommendation that clears sends no webhook.
- **Acted on** when the number of slot-owning primaries falls below the lowest count seen while it is open. When the recommendation is open, `scale.recommendation_cleared` fires with `reason: acted_on`. A snoozed one is marked acted on and sends no webhook. If the count grows, the recommendation keeps one shard fewer than the new count. Once that higher count has stayed for an hour, it becomes the lowest count a later fall must go below, so removing a shard from it is acted on. A primary that appears and leaves within that hour is not a shard removed. The recommendation still clears after 24 hours of measured minutes in which one shard fewer is not recommended, because a recent scale out blocks it. After a removal, no new scale-in recommendation opens for 14 days.
- **Turning scale in off** clears an open scale-in recommendation, with `reason: disabled`.

After a shard is removed, BetterDB measures the same window as for scale out, of the configured length and two hours by default, once the slots have stayed put for an hour. The load is meant to rise. The verdict is **improved** when no scale-out rule fires in that window, **worse** when one fires, and **inconclusive** when the window was not covered, CPU or memory could not be read in it, or the change could not be judged within 7 days, for example because the shard count kept changing or a primary stayed down. No new scale-in recommendation opens while one is being measured. The change is listed on the [Outcomes](outcomes) page.

## Settings

Settings are kept per cluster. Changing them needs an admin where sign-in is on; without sign-in anyone can change them, as with the placement policy.

| Setting | Default | Range |
| --- | --- | --- |
| Enabled | on | |
| CPU average | 70% | 30 to 95 |
| CPU busiest primary, with its average floor | 80% / 50% | 30 to 99 |
| Memory average | 70% | 30 to 95 |
| Memory busiest primary, with its average floor | 80% / 50% | 30 to 99 |
| Window | 2 hours | 30 minutes to 24 hours |
| Target after scaling | 50% | 30 to 65, below both average lines |
| Memory forecast horizon | 7 days | 1 to 30, or off |
| Scale in | off | on or off; see [Scale in](#scale-in) |

The busiest-primary line must not be below its average line, and the floor must not be above it. The defaults follow Google's published Memorystore guidance.

Changing a line or the window evaluates the stored series again at once; no history is lost. Turning the feature off for a cluster clears its open recommendation. The lines of scale in (40% and 60%, 14 days, 1.5 times headroom) are fixed; the target after scaling applies to its projection.

## Tiers

Collection and evaluation run on every tier.

- **Community** sees the state, and for a recommendation in either direction only that it exists: "This cluster has a scaling recommendation. Details are available on Pro."
- **Pro** (`scalingRecommendation`) adds the target, the evidence, the projection, the chart, the table of primaries, the history, snooze, settings, the inbox item, the two webhooks and the outcomes entry, for scale out and scale in.

## API

All routes take the cluster's connection in the `x-connection-id` header. A member connection of a cluster reads its seed's recommendation.

| Route | Tier | |
| --- | --- | --- |
| `GET /api/scale-recommendation` | All | The state. Pro also gets the evaluation, the open recommendation, a recommendation being measured, the chart series and the settings. |
| `GET /api/scale-recommendation/history` | Pro | Open and past recommendations, newest first. |
| `GET /api/scale-recommendation/settings` | Pro | The settings. |
| `PUT /api/scale-recommendation/settings` | Pro, admin | Saves the full settings object. An invalid field returns `400` with one line per field in `errors`. |
| `POST /api/scale-recommendation/snooze` | Pro, admin | Body `{ "days": 7 \| 30, "note": "..." }`. `404` when there is no open recommendation. |
| `DELETE /api/scale-recommendation/snooze` | Pro, admin | Ends the snooze. |

## Related pages

- **Scaling Readiness** (`/scaling-readiness`) scores how close each connection is to its own limits.
- [Cache Size Simulator](cache-size-simulator) sizes a cloud deployment for the dataset.
- [Webhooks](webhooks.md#scalerecommended-pro) describes the two events.
