## Findings

All numbers are for product commit `3f0eb62b`, Valkey 9.1.3, 12 nodes (6 primaries, 6 replicas, 3 zones) and a node timeout of 5 s. 420 trials were recorded, 30 per scenario. Section numbers point at the tables below. Comparisons with 6 nodes refer to `results/stage2-6n-5s/report.md`, which used the same pin and scenarios.

1. **No control raised an event.** None of the 210 control trials raised an event at any coverage, any N or any join variant (section 6): 0 of 30 per scenario, a 95% upper bound of 11% per trial. The views differed during the clean join (30 of 30 trials, at most 4 samples in a row), the legacy reshard (21 of 30, at most 3) and the atomic migration (8 of 30, at most 1). No control's views differed at two rounds in a row (section 2).

2. **Partitions were raised by every setting from outside, and by none from the seed's side of the cut.** 100% [89–100] and 0% [0–11] at every coverage and N (sections 1 and 4). At zone 1, N = 3 the minority partition was raised at 20 s [19 s–21 s] and the zone partition at 18 s [18 s–18 s] (section 3). On the minority partition, all nodes was 2.5 s [1.8, 3.1] sooner than zone 1, and k=2 1.6 s [1.1, 2.0] later. On the zone partition, k=4, k=5, zone 2 and all nodes were the same as zone 1, and k=3 was 0.1 s [0.0, 0.3] later (section 12). The first event was critical in 67% of minority-partition replays, against 13% at 6 nodes (section 7).

3. **Coverage separates more on the partial join at 12 nodes.** zone 1 raised 87% [84–91], k=3 89% [86–92], k=4 95% [93–97], k=5 98% [97–99], and zone 2 and all nodes 100% (section 1). Against zone 1: k=3 is a tie, k=4 is 7.6 points [5.6, 9.7] higher, k=5 10.8 [8.2, 13.3], zone 2 12.4 [9.1, 15.7] and all nodes 12.6 [9.2, 16.0]. All nodes was also 5.1 s [4.7, 5.5] sooner, and the others less than 1 s sooner (section 12). k=2 was 12.3 points [10.3, 14.2] lower than zone 1.

4. **At 12 nodes the lasting partial join was raised as `partial_membership`.** zone 1 raised 87% [83–91] at 94 s [94 s–95 s], and its first event was `partial_membership` in 84% of raised replays (sections 1, 3 and 7). At 6 nodes the same coverage was raised mostly as failure flags, at 66 s. zone 2 and all nodes raised 100% [99–100] and 100% [89–100]. Against zone 1 they were 13.0 points [9.4, 16.7] and 13.3 points [9.5, 17.2] higher, and 9.8 s and 18.5 s sooner (section 12). k=2 raised 69% [66–72] and k=1, which cannot be set, 25% [20–30].

5. **Each round of persistence costs 5 s on the partitions and the partial join.** With zone 1, N = 2 was 5.0 s sooner and N = 5 10.0 s later on both partitions and the partial join, with the same raise rate in every trial (section 12). On the lasting partial join N = 2 was 8.9 s [4.1, 14.6] sooner and N = 5 3.1 s [0.4, 6.9] later. Events closed 8–9 s, 13–14 s and 23–24 s after the heal at N = 2, 3 and 5 (section 8).

6. **Killed primary, paused node and flapping node were never raised.** Their views never differed at two rounds in a row (section 2).

7. **Asking more nodes costs more at 12 nodes.** While idle, zone 1 makes 2 extra reads (3.0 KB) per round, zone 2 makes 5 (7.4 KB), and all nodes 11 (16.4 KB), which is 132 extra reads a minute (section 11). At 12 nodes zone 2 reaches 2 per zone, which it could not do at 6.

Recording quality (section 13): 4 lanes ran at once. 4 attempts were dropped because host load crossed the limit, and were recorded again. No kept trial had a p99 tick lateness over 37 ms. The shipped setting raised no event before the injection in any trial.
