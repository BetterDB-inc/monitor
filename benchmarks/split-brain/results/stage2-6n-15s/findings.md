## Findings

All numbers are for product commit `3f0eb62b`, Valkey 9.1.3, 6 nodes and a node timeout of 15 s, the Valkey default. 420 trials were recorded, 30 per scenario. Section numbers point at the tables below. Comparisons with 5 s refer to `results/stage2-6n-5s/report.md`, which used the same pin and scenarios.

1. **No control raised an event.** None of the 210 control trials raised an event at any coverage, any N or any join variant (section 6): 0 of 30 per scenario, a 95% upper bound of 11% per trial. The clean join's views differed in 30 of 30 trials (at most 6 samples in a row), and in 3 trials at two rounds in a row of some seed, without an event.

2. **The flapping node is raised at N = 2 and at nothing higher.** With a 15 s node timeout the flapping node's dispute lasted longer: the views differed for up to 16 samples in a row, and at 3 rounds in a row in every trial (section 2). At N = 2, zone 1 raised 28% [20–37], all nodes 31% [23–41], k=2 21% [15–29] and k=1 8% [5–11]. At N = 3 and N = 5 nothing was raised (section 1). zone 1 at N = 2 is 28.0 points [20.0, 36.7] above N = 3 (section 12). Every event raised at N = 2 had closed before the flapping stopped (section 8). At 5 s no setting raised the flapping node at any N.

3. **Partitions were raised by every setting, 13–14 s later than at 5 s at zone 1.** 100% [89–100] at every coverage and N from outside, and 0% from the seed's side of the cut (sections 1 and 4). At zone 1, N = 3 the minority partition was raised at 33 s [33 s–34 s] and the zone partition at 31 s [30 s–31 s], against 19 s and 18 s at 5 s (section 3). The cluster-state signal fired at a median of 20 s, against 7–8 s at 5 s (section 9).

4. **N costs less than a full round here.** Against zone 1, N = 3: N = 2 was 0.7 s [0.2, 1.3] sooner on the minority partition and 4.9 s [4.7, 5.0] on the zone partition, and N = 5 was 5.3 s [5.0, 5.6] and 7.3 s [6.8, 7.7] later (section 12). At 5 s the same steps were 5.0 s and 10.0 s. The detector waits for a failure-flag dispute to be one node timeout old before it counts it, so at 15 s that wait, not the round count, sets most of the delay.

5. **The partial join: the same raise rates as at 5 s from k=3 up, and full coverage is 20 s sooner.** zone 1 89% [82–96], k=3 90% [83–96], and 100% [89–100] for k=4, k=5, zone 2 and all nodes, as at 5 s. k=2 raised 80% [73–86] against 78% at 5 s, and k=1 61% [56–66] against 55% (section 1). Against zone 1, k=4 to all are 10.6 points [4.4, 17.8] higher. k=5, zone 2 and all nodes were 19.4–20.3 s sooner, and k=4 only 2.8 s sooner (section 12). zone 1 raised at 35 s [35 s–36 s] and all nodes at 15 s [15 s–15 s] (section 3).

6. **The lasting partial join was raised by every coverage of 3 or more nodes.** zone 1 96% [92–99] at 69 s [55 s–93 s], all nodes 100% [89–100] at 57 s [42 s–65 s] (sections 1 and 3). At zone 1 the first event was `topology_divergence` over failure flags in 61% of raised replays and `partial_membership` in 37% (section 7). k=1, which cannot be set, raised 31% [26–37], and missed every replay of 1 trial.

7. **Killed primary and paused node were still never raised.** Their views differed at two rounds in a row in 1 and 3 trials of 30, and at three rounds in none (section 2). 0% at every setting (section 1).

Recording quality (section 13): 5 lanes ran at once. 5 attempts were dropped because host load crossed the limit, and were recorded again. No kept trial had a p99 tick lateness over 12 ms. The shipped setting raised no event before the injection in any trial.
