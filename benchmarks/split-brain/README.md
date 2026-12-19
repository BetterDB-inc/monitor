# Split-brain detection benchmark

Measures how often the topology divergence detector raises an event for real
cluster faults and for healthy operations, depending on how many nodes it asks
(`nodesPerZone`, `randomNodes`) and how many rounds a disagreement must last
(`minRounds`). Results are in [RESULTS.md](RESULTS.md).

## How it works

1. **Record.** Each trial builds a fresh Valkey cluster in Docker, injects one
   fault or runs one healthy operation, and asks every node once a second for
   `CLUSTER NODES`, `CLUSTER INFO` and `CLUSTER GETSLOTMIGRATIONS`. The answers
   are saved as one gzipped trace per trial under `runs/`.
2. **Replay.** Every trace is fed to the detector code of this repository
   (imported by path, not copied) once per sampling setting, seed node, round
   phase and random draw. One recording therefore answers every setting on
   exactly the same cluster behaviour.
3. **Report.** Per-trial outcomes are turned into rates with 95% intervals,
   times to the first event and to the first slot owner dispute between two
   named owners (the critical event the `split_brain` incident rule starts
   from), cost per
   round and paired comparisons.

The detector modules are imported as they are. The small piece of
`anomaly.service.ts` that turns a detector round into raised and closed events
cannot be imported without the whole service, so it is restated in
`src/judge.ts`. It raises both events the service raises for a round: a
cluster view divergence (`topology_divergence`) and a partly joined node
(`partial_membership`). Either one counts as detected, and the report says
which one fired first. `test/judge.test.ts` replays the service's own test cases
through it. `product-pin.json` holds the hashes of the imported files and of
the service files the glue was restated from; replay refuses to run when any
of them differs. Replay writes the pinned commit into every trial and copies
the pin into the results folder as `product-pin.json`. Report checks the trials
against that copy, not against the working tree, so a results set can be
reported again after the product moves on. It prints the commit, and refuses
trials that carry no pin, more than one pin, or a pin other than the set's own.
A results set without its own copy is checked against the current pin.

## Scenarios

| scenario | kind | what happens |
| --- | --- | --- |
| zone-partition | fault | one zone is cut off from the other two for 60 s |
| minority-partition | fault | two nodes from different zones are cut off for 60 s |
| killed-primary | fault | a primary is killed and stays down |
| paused-node | fault | a primary is frozen for 3 × node timeout, then resumed |
| flapping-node | fault | a primary is cut off and reconnected 5 times, 1.5 × node timeout each way |
| partial-join | fault | a new node meets the cluster but cannot reach half of it for 150 s |
| partial-join-lasting | fault | as partial-join, but the nodes cut off from the new node also reset every cluster bus segment that names it, so gossip never brings it to them and it stays known to only part of the cluster for 180 s; their views are read every second and once more just before the heal, and an attempt in which one of them lists the joiner is dropped; the heal then runs `CLUSTER MEET` on them. The reset also hits about half of the healthy heartbeats to those nodes, so healthy nodes get flagged as failing during the hold |
| idle | control | nothing happens |
| manual-failover | control | `CLUSTER FAILOVER` on a replica |
| slot-migration-atomic | control | `CLUSTER MIGRATESLOTS` of 1000 slots (about 49k keys) from each primary in turn, with the primaries' links limited to 20 Mbit/s so a move takes 6–7 s; a move that does not end as `success` drops the attempt |
| slot-migration-legacy | control | `valkey-cli --cluster reshard` of 3000 slots (about 140k keys), about 9 s, or 55% of the source's slots when that is fewer, as with a larger `--size`; a reshard that reports an error or moves fewer slots drops the attempt |
| rolling-restart | control | every node restarted, one at a time; a restart after which the cluster does not agree again within 60 s drops the attempt |
| slow-node | control | 800 ms ± 200 ms of network delay on one node for 60 s |
| clean-join | control | a new node meets the cluster with nothing blocked |

## Running it

Needs Docker, Node 22 and pnpm 9. The package is standalone; install inside
this directory.

```bash
pnpm install
pnpm bench build
pnpm bench record --out stage1 --lanes 1,2,3,4 --trials 30
pnpm bench replay --runs stage1
pnpm bench report --results stage1
pnpm test
```

- `record` is resumable: trials that already have a trace are skipped. It
  refuses to record into a folder that holds any trace recorded with another
  `--node-timeout` or `--size`, whichever scenarios are asked for. Each lane
  is one cluster on its own Docker network (`sbb-l<lane>`, subnet
  `172.30.<100+lane>.0/24`). At 6 nodes a lane uses host ports
  `73<lane>1`–`73<lane>7`; with a larger `--size` the step between lanes
  grows so that lanes never share a port. Options:
  `--scenarios a,b`, `--node-timeout 5000`, `--size 6`, `--seed 697`.
- Everything it creates is named `sbb-*` and labelled `sbb.bench=697`. It never
  touches other containers. `pnpm bench down` removes what is left after an
  interrupted run.
- Do not run it next to other heavy work. `record` refuses to start when the
  1-minute host load is over `--max-load` (default: three quarters of the CPU
  count) or fewer than `--min-free-ports` local ports are free (default 8000).
  It checks again before every trial and waits up to `--max-wait-minutes`
  (default 30) for the host to calm down, then stops; run the same command
  again to continue. Both numbers are sampled every five seconds while a
  trial records. An attempt that crosses a limit, or fails for any other
  reason, is dropped and the trial is recorded again, up to three times per
  run. Dropped attempts are listed with their reason in `dropped.jsonl` next to
  the traces. The kept trials carry the attempt number, the reasons of their
  dropped attempts, the tick lateness with a flag for a p99 over 250 ms, the
  load, the free ports and the Docker VM load in their first line, so a noisy
  trial can still be thrown out later. The report counts them per scenario.
  `pnpm bench host` prints the current numbers.
- `pnpm bench inspect <trace>` prints one line per second of a recording.
- After a change to a pinned product file: check `src/judge.ts` against the
  service, run `pnpm test`, then `pnpm bench pin <commit>` (it refuses when
  the working tree differs from that commit in a pinned file), then `replay`
  and `report` again. The recordings stay valid.
- To replay a results set at its own pin after the product has moved on, check
  out the bench in a separate worktree, restore the pinned files and the pin
  from that set, link the recordings in, then replay:

  ```bash
  git worktree add ../bench-at-pin HEAD
  cd ../bench-at-pin
  git checkout <commit from results/<name>/product-pin.json> -- <the files it lists>
  cp <original checkout>/benchmarks/split-brain/results/<name>/product-pin.json benchmarks/split-brain/product-pin.json
  ln -s <original checkout>/benchmarks/split-brain/runs benchmarks/split-brain/runs
  ```

  `runs/` is not in git, so the new worktree has no recordings until they are
  linked or copied in; the results folder holds outcomes, not recordings. The
  pin is copied from the original checkout too, in case the set is not
  committed yet.
  Install the dependencies there as in any checkout. Replay then checks the
  restored files against that pin and refuses to run if any differs. Use the
  bench from the commit that added the results set instead of `HEAD` when the
  set's pin lists other files than `PINNED_FILES` in `src/product.ts` (the
  Stage 1 pin does: it predates `partial-membership.ts` and
  `topology-targets.ts`, so the current bench refuses it), or when the bench no
  longer type-checks against the restored files.

## Layout

| path | what |
| --- | --- |
| `src/cluster.ts`, `src/docker.ts`, `src/resp.ts` | build clusters and talk to nodes |
| `src/scenarios.ts` | the faults and the healthy operations |
| `src/recorder.ts`, `src/trial.ts`, `src/run.ts` | record one trial, run many |
| `src/product.ts` | the detector imports and the pin check |
| `src/judge.ts` | the restated service glue |
| `src/replay.ts`, `src/collect.ts` | replay one trace, aggregate one trial |
| `src/stats.ts`, `src/report.ts` | intervals and the report tables |
| `results/<stage>/trials.jsonl.gz` | per-trial outcomes the report is built from |
| `results/<stage>/findings.md`, `limitations.md` | the hand-written parts of the report |
| `results/<stage>/product-pin.json` | the pin the trials were replayed at |
