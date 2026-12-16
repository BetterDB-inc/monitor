# Placement benchmark

Checks the slot placement work against the scenarios of the placement autopilot
design. This is the first of its three layers: a deterministic simulator with
no Docker. Each phase adds the scenarios it needs.

## How it works

- `src/model.ts` is a per-slot load model: a base CPU and network rate for every
  slot, plus single hot slots. It turns the model into cumulative
  `CLUSTER SLOT-STATS` counters at any simulated second.
- `src/simulate.ts` feeds those counters every 15 simulated seconds into the
  real `ShardLoadTracker`, then runs the real hot shard judgement, rebalance
  planner and placement balance on the last sample.
- `src/scenarios.ts` holds the scenarios and checks their expectations.

The product modules are imported by path, not copied. A few small pieces cannot
be imported without their Nest services, so `src/glue.ts` restates them: the
list of shards the anomaly service hands the planner, how it reads the key names
of a hot shard and turns them into hash-tag advice, and the facts the placement
service reads before it judges support. `product-pin.json` holds the hashes of
the imported files and of those two services; the run and the tests refuse to
start when any of them differs.

## Scenarios

| # | Variant | Expectation |
| --- | --- | --- |
| B2 | Single hot key: one slot carries 85% of its shard and more than the node CPU limit | The shard is hot and over the trigger, no plan in any mode, and the `key_level` explanation names the slot |
| B2 | Hash tag, with and without an LFU policy: 90% of the hot slot's keys share `{42}` and the slot holds 40x the median key count | Still `key_level`; the advice names the tag and the crowded slot, each top slot is listed once, and with LFU the hot key leads the hot keys |
| B1 | One of 6 shards at 3x the median by slot CPU over 200 warm slots; then with 200k µs/s of CPU on every node that no slot accounts for | One action, every step done, verdict `pass` on node CPU, and the shard ends at or under `resolveRatio` by slot CPU. The 7 days without a further action wait for the proposer |
| B5a | After the B1 move with overhead, a target gets 600k µs/s more CPU and ends over `nodeCpuLimit` | Verdict `worse` naming the target, a rollback action moves every step back, the slots are on the source, the move ends `rolled_back`, the source is quarantined and the Auto gate says so, and the action keeps the node CPU before, the projection and the measured load |
| B5b | The B1 move with overhead, but the CPU of the moved slots stays on the source | Verdict `ineffective`, nothing rolled back, the slots stay on the targets, the source is quarantined |
| B5c | The B1 move with overhead; 30% of the moved slots' requests keep going to the source as `MOVED` | Verdict `ineffective`, nothing rolled back, `explanation` `stale_slot_maps` with the source's row `sustained` at about 30% of the moved slots' request rate, and the Auto gate holds the next move as `stale_clients` |
| B5c | The same with clients that refresh after the first `MOVED` (a burst in the first 10 s) | No row `sustained`, no `explanation`, verdict as B1 |
| B6 | The target's PING goes to 200 ms while a step runs | One `CANCELSLOTMIGRATIONS` within 6 s, no further step, the action ends `aborted` with the trip as its message, and one WARNING event, resolved when the action ends |
| B6 | The same, with a slot migration on the source the action did not start; a person's Cancel while it runs | No cancel is sent, the action waits in `aborted_pending` naming the other job, the Cancel answers `409` naming it, and the action ends `aborted` once its own step is done, or is verified when that was its last step |
| B6 | The source's PING goes to 200 ms while a step of the B5a rollback runs | One `CANCELSLOTMIGRATIONS` within 6 s; the rollback and the move it rolls back end `rollback_failed` |
| B7 | 5 hot shards clicked at once and again every minute for 4 hours, with 4 jobs per hour; then with 250 MiB per hour, with `autoRollback` off | No rolling hour holds more than `maxMigrationsPerHour` moves, no move starts once the hour's estimated bytes reach `maxBytesPerHour`, one migration runs at a time, every shard gets its turn and every action ends with no step left planned |
| B7, in Auto | The same 5 hot shards, all their plans offered to the proposer every 30 s for twice the hours, under Auto's half budget: 2 jobs and 1024 MiB per hour; then 5 jobs and 125 MiB per hour | No rolling hour holds more than 2 moves, or more than 125 MiB in the second case, one migration runs at a time, and the proposer starves no shard: every one starts |
| B9, in Auto | 3 hot shards of 12 that, each planned alone under the Auto policy, pick the same 4 targets; their plans offered every 30 s for 3 hours | The detected hot shards are the 3 heated ones, each action starts the first plan offered at its launch, every hot shard starts once, one action runs at a time, every action passes, no target ends over the trigger line or `nodeCpuLimit`, and a plan sending moved slots straight back is held for `churn` |
| B10 | The B1 shape on 8 shards with overhead; the third of four steps stays blocked for 30 min | The first two steps finish, the last two are not sent, and the move is verified on the two finished steps against their own projection and passes |
| B11 | The monitor restarts while a step runs; the monitor dies between sending `MIGRATESLOTS` and its reply | The new runner adopts the job as ours, the budget counts it, each step is sent once, the action succeeds and the verdict is `pass` |
| B12 | The same cluster as two seed connections, two runners on one store, the runner of the running step killed | Two clicks start one action, the survivor follows the job and sends the next step, each step is sent once, and the lock is free afterwards |
| B12, in Auto | Two monitors on one store, each offered a plan on its own connection, and the two plans share no node | One action starts on the pass, and the other plan starts once it has ended |
| Every runner scenario, in Auto | B1, B5, B5c, B6, B7, B10, B11 and B12 again, each move offered to the real `PlacementProposer`, with twice the Approve budget so Auto's half matches it (B7 keeps Auto's own) | The same expectations, and every move is approved by the system, stores the CPU rate of its source from before it starts, and Auto asks to pause only on a slot migration it did not start; B6 with the other job asks to pause once, on that job |
| B14 | A hot shard whose moving slots take 8.6 MiB/s of writes; 256/64/60 limits; no step timed yet | The plan carries an `export_buffer_estimate` warning; the first step fails; the action ends `failed` naming the export buffer from the disconnect counter; the next proposal off that source is held as `export_buffer` |
| B14 | The same, after the limit is raised to 1 GiB | The hold lifts, the move completes, its snapshot is timed, and the next forecast is measured |
| B14 | A timed rate on the cluster and a step whose forecast passes the hard limit | Held as `export_buffer`; no `MIGRATESLOTS` is sent |
| B8 | Self-hosted control | Supported; every mode available |
| B8 | ElastiCache host name; the provider override | `provider_managed`; Approve and Auto refused, Recommend available |
| B8 | Self-hosted EC2 host with Amazon Linux in the OS field | Supported; the OS field is never a managed signal |
| B8 | `NOPERM` on a slot move; a renamed command; Valkey 8.1 | `acl`, `command_unavailable`, `server_version`; Approve and Auto refused |
| B8 | A primary loads a module without atomic slot migration support in `INFO modules`; a slot move refused naming a module while `INFO modules` cannot be read | `module_unsupported`; Approve and Auto refused, Recommend available |
| B8 | `METRICS_SLOT_STATS_TOP_N=0` | `slot_stats_off`; only Observe |
| B8 | `STORAGE_TYPE=memory` | `memory_storage`; Approve and Auto refused, Recommend clean |

The B2 hash-tag variants read key names from a fake node built from the model,
through the same product functions the anomaly service calls. B8's count of
write commands still waits: the emulated cluster below has no support facts.

B1, B5, B5c, B6, B7, B10, B11, B12 and B14 run the real `PlacementRunner` on the real memory storage
against `src/executor.ts`, an emulated cluster. `MIGRATESLOTS` moves slot
ownership after a time that grows with the bytes of the keys it moves,
`GETSLOTMIGRATIONS` lists the running, finished and cancelled jobs, and
`CANCELSLOTMIGRATIONS` stops the jobs of a node. B14 turns on a slot export model: a job snapshots at a set rate while its source holds the writes of the moving slots in an export buffer (`mem_cluster_slot_export`), then replicates while the buffer drains; when the buffer passes the hard limit of `client-output-buffer-limit replica` the job fails with `Connection lost to target` and the source counts a `client_output_buffer_limit_disconnections`. Only the hard limit is emulated. `PING` answers in 1 ms unless a
scenario slows a node, and the runner's guard pings once per simulated second.
A port can die after a send and before its reply. Each node's CPU counter
adds the CPU of the slots it owns, a fixed overhead, and any extra a scenario
gives it; a scenario can also keep a slot's CPU on its old node after the slot
moves. Each node also counts its commands and the `MOVED` replies of clients
that keep sending a share of a moved slot's requests to its old owner (for good,
or only for a few seconds once they refresh). The runner reads the counters every
15 simulated seconds, as the monitor reads `INFO cpu stats errorstats`, and judges
each finished move on them. B7 turns
`autoRollback` off: its moves stack onto the same targets in a static load, and
rollbacks skip the byte budget that B7 checks. The port restates what the anomaly service checks before a
run: an open action or a running migration refuses it, and the real placement
gate decides with the budget the runner reads from storage and the shards
quarantined by the actions in it. The byte budget
only stops new moves once it is used; trimming a plan to the bytes left comes
with the proposer.

## Running it

Needs Node 22 and pnpm 9. The package is standalone; install inside this
directory.

```bash
pnpm install
pnpm bench
pnpm test
pnpm typecheck
```

`pnpm bench` prints every check and exits with 1 when a scenario fails.

After a change to a pinned file, check `src/glue.ts` against it, commit, and
pin that commit:

```bash
pnpm bench pin <commit>
```

While the placement work is on its branch, the pin names a branch commit,
which a squash-merge does not keep. After the merge, pin the merge commit on
master the same way.
