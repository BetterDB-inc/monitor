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
| B6 | The target's PING goes to 200 ms while a step runs | One `CANCELSLOTMIGRATIONS` within 6 s, no further step, the action ends `aborted` with the trip as its message, and one WARNING event, resolved when the action ends |
| B6 | The same, with a slot migration on the source the action did not start; a person's Cancel while it runs | No cancel is sent, the action waits in `aborted_pending` naming the other job, the Cancel answers `409` naming it, and the action ends `aborted` once its own step is done, or is verified when that was its last step |
| B7 | 5 hot shards clicked at once and again every minute for 4 hours, with 4 jobs per hour; then with 250 MiB per hour | No rolling hour holds more than `maxMigrationsPerHour` moves, no move starts once the hour's estimated bytes reach `maxBytesPerHour`, one migration runs at a time, every shard gets its turn and every action ends with no step left planned |
| B11 | The monitor restarts while a step runs; the monitor dies between sending `MIGRATESLOTS` and its reply | The new runner adopts the job as ours, the budget counts it, each step is sent once and the action succeeds |
| B12 | The same cluster as two seed connections, two runners on one store, the runner of the running step killed | Two clicks start one action, the survivor follows the job and sends the next step, each step is sent once, and the lock is free afterwards |
| B8 | Self-hosted control | Supported; every mode available |
| B8 | ElastiCache host name; the provider override | `provider_managed`; Approve and Auto refused, Recommend available |
| B8 | Self-hosted EC2 host with Amazon Linux in the OS field | Supported; the OS field is never a managed signal |
| B8 | `NOPERM` on a slot move; a renamed command; Valkey 8.1 | `acl`, `command_unavailable`, `server_version`; Approve and Auto refused |
| B8 | `METRICS_SLOT_STATS_TOP_N=0` | `slot_stats_off`; only Observe |
| B8 | `STORAGE_TYPE=memory` | `memory_storage`; Approve and Auto refused, Recommend clean |

The B2 hash-tag variants read key names from a fake node built from the model,
through the same product functions the anomaly service calls. B8's count of
write commands still waits: the emulated cluster below has no support facts.

B6, B7, B11 and B12 run the real `PlacementRunner` on the real memory storage
against `src/executor.ts`, an emulated cluster. `MIGRATESLOTS` moves slot
ownership after a time that grows with the bytes of the keys it moves,
`GETSLOTMIGRATIONS` lists the running, finished and cancelled jobs, and
`CANCELSLOTMIGRATIONS` stops the jobs of a node. `PING` answers in 1 ms unless a
scenario slows a node, and the runner's guard pings once per simulated second.
A port can die after a send and before its reply. The port restates what the anomaly service checks before a
run: an open action or a running migration refuses it, and the real placement
gate decides with the budget the runner reads from storage. The byte budget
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
