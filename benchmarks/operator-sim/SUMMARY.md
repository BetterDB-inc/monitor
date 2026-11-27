# BetterDB Monitor vs. a 12×2 Valkey cluster — run `2026-11-27T10-05-46-212-s42`

> Tested on a 12-shard × 2-replica Valkey cluster on a single host (kind); synthetic workload; **not prod numbers**. Times are detection latencies on this rig, not SLAs.

**Setup.** 12 shards × (1 + 2) = 36 pods, cluster mode, valkey-operator 0.9.0, `valkey/valkey:9.1.2`, maxmemory 256mb/node, no persistence. kind v1.37.0 on 16 vCPU / 63 GiB, linux 6.6.144-3-MANJARO. BetterDB `betterdb/monitor:0.56.0-no-ai`, headless-Service seed, 36 auto-registered node connections, 1 s anomaly poll. Load: app-gen 3000 rps (GLIDE, messaging mix) + memtier 128 req/s; 1,000,000 keys preloaded.

**Result: 1/1 injections detected on target; 332 unmatched detections (false positives) — slowlog_last_id ×242, connections ×74, group:slow_queries ×11, group:connection_leak ×3.**

| phase | target | detected | inject→detect | onset→detect | what BetterDB said | ground truth |
|---|---|---|---|---|---|---|
| rollingUpdate | cluster | yes (exact) | 124.5 s | -2.1 s | critical replication_role @valkey-bz-0-0-0: CRITICAL: Node role changed from master to replica — possible failover or split-brain dete; group node_failover: Node failover detected — this instance transitioned role | 12/12 shards promoted; 12 shards had a primary with 0 attached replicas |

"onset→detect" measures from the first ground-truth signal (e.g. first eviction, first slowlog entry, replica promotion), which is the fairer number; negative = BetterDB flagged before our 1 s/5 s truth sampling saw it.

**Misses and false positives.** No misses. Unmatched detections by metric: connections 74, group:connection_leak 3, group:slow_queries 11, keyspace_misses 2, slowlog_last_id 242.

**Operator lifecycle observations.**
- Primary kill not run.
- Rolling update took 888.2 s; first/last shard promotion at 126.6 s / 830.4 s.
- Primary with zero attached replicas during the roll (1 s sampling of connected_slaves; cf. operator #563) in 12/12 shards — longest per shard: shard 0 54 s, shard 1 41 s, shard 2 13 s, shard 3 12 s, shard 4 32 s, shard 5 11 s, shard 6 12 s, shard 7 12 s, shard 8 12 s, shard 9 13 s, shard 10 13 s, shard 11 12 s.
- Spans with no replica reporting master_link_status:up (5 s sampling): shard 0: 50–115 s, 705–710 s; shard 1: 185–245 s; shard 2: 295–320 s; shard 3: 350–370 s; shard 4: 400–440 s; shard 5: 480–505 s; shard 6: 525–530 s, 535–555 s; shard 7: 525–530 s, 585–605 s; shard 8: 525–530 s, 635–655 s; shard 9: 525–530 s, 690–710 s; shard 10: 525–530 s, 740–765 s; shard 11: 525–530 s, 795–820 s.

**Next steps.** Repeat on dedicated hardware to remove host-contention noise; run the hard-kill variant; compare stock v0.55.0 against the counter-rate fix branch on the same timeline.

![timeline](runs/2026-11-27T10-05-46-212-s42/timeline.svg)
