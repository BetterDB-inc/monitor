import {
  FORK_OOM_CRIT_FRACTION,
  FORK_OOM_WARN_FRACTION,
  FORK_PROJECT_WRITE_RATE_PER_SEC,
  FORK_REARM_MS,
  SLOW_FORK_USEC,
  ForkMemoryInput,
  acknowledgeForkMemoryFinding,
  createForkMemoryState,
  evaluateForkMemoryRisk,
  forkLimitSetting,
  forkMemoryRearm,
  noteForkEventResolved,
} from '../fork-memory-risk-detector';

const GB = 1024 * 1024 * 1024;
const TOTAL = 16 * GB;

describe('evaluateForkMemoryRisk', () => {
  const base = 1_700_000_000_000;

  function input(over: Partial<ForkMemoryInput> = {}): ForkMemoryInput {
    return {
      bgsaveInProgress: false,
      aofRewriteInProgress: false,
      currentCowSize: null,
      rdbLastCowSize: null,
      aofLastCowSize: null,
      latestForkUsec: 20_000,
      usedMemory: 4 * GB,
      usedMemoryRss: 4 * GB,
      totalSystemMemory: TOTAL,
      writeRatePerSec: 0,
      timestamp: base,
      ...over,
    };
  }

  it('exports thresholds with the documented defaults', () => {
    expect(FORK_OOM_WARN_FRACTION).toBe(0.8);
    expect(FORK_OOM_CRIT_FRACTION).toBe(0.9);
    expect(SLOW_FORK_USEC).toBe(500_000);
  });

  it('stays quiet with no save in progress and low write pressure', () => {
    const state = createForkMemoryState();
    expect(evaluateForkMemoryRisk(state, input())).toBeNull();
  });

  it('stays quiet during a live save with safe headroom', () => {
    const state = createForkMemoryState();
    // 8GB + 0 COW = 8/16 = 50% → well under the warning fraction.
    const finding = evaluateForkMemoryRisk(
      state,
      input({ bgsaveInProgress: true, usedMemoryRss: 8 * GB, currentCowSize: 0 }),
    );
    expect(finding).toBeNull();
  });

  it('fires CRITICAL when a live save projects >= 90% of system memory', () => {
    const state = createForkMemoryState();
    // 14GB RSS + 1GB COW = 15/16 = 93.75% → critical.
    const finding = evaluateForkMemoryRisk(
      state,
      input({ bgsaveInProgress: true, usedMemoryRss: 14 * GB, currentCowSize: 1 * GB }),
    );
    expect(finding).not.toBeNull();
    expect(finding!.level).toBe('critical');
    expect(finding!.kind).toBe('live-cow-oom');
    expect(finding!.projectedFraction).toBeCloseTo(15 / 16, 5);
    expect(finding!.message).toContain('valkey#3609');
    expect(finding!.message).toContain('93.8%');
    expect(finding!.message).toContain('BGSAVE in progress');
    expect(finding!.message).toContain('vm.overcommit_memory=1');
    expect(finding!.message).toContain('forkless');
  });

  it('fires WARNING when a live save projects 80-90% of system memory', () => {
    const state = createForkMemoryState();
    // 13GB RSS + 0.2GB COW = 13.2/16 = 82.5% → warning.
    const finding = evaluateForkMemoryRisk(
      state,
      input({ bgsaveInProgress: true, usedMemoryRss: 13 * GB, currentCowSize: 0.2 * GB }),
    );
    expect(finding).not.toBeNull();
    expect(finding!.level).toBe('warning');
    expect(finding!.kind).toBe('live-cow-oom');
  });

  it('labels an AOF rewrite when only aof_rewrite_in_progress is set', () => {
    const state = createForkMemoryState();
    const finding = evaluateForkMemoryRisk(
      state,
      input({ aofRewriteInProgress: true, usedMemoryRss: 14 * GB, currentCowSize: 1 * GB }),
    );
    expect(finding!.message).toContain('AOF rewrite in progress');
  });

  it('falls back to used_memory when used_memory_rss is missing (live path)', () => {
    const state = createForkMemoryState();
    const finding = evaluateForkMemoryRisk(
      state,
      input({
        bgsaveInProgress: true,
        usedMemoryRss: null,
        usedMemory: 14 * GB,
        currentCowSize: 1 * GB,
      }),
    );
    expect(finding).not.toBeNull();
    expect(finding!.level).toBe('critical');
  });

  it('fires WARNING for the projected next fork when idle with high write pressure', () => {
    const state = createForkMemoryState();
    // No save; 13GB RSS + 0.5GB last-save COW = 13.5/16 = 84.4% and heavy writes.
    const finding = evaluateForkMemoryRisk(
      state,
      input({
        usedMemoryRss: 13 * GB,
        rdbLastCowSize: 0.5 * GB,
        writeRatePerSec: FORK_PROJECT_WRITE_RATE_PER_SEC + 1,
      }),
    );
    expect(finding).not.toBeNull();
    expect(finding!.level).toBe('warning');
    expect(finding!.kind).toBe('projected-fork-oom');
    expect(finding!.message).toContain('No save in progress');
    expect(finding!.message).toContain('valkey#3609');
    expect(finding!.message).toContain('write rate');
  });

  it('re-arms the projected warning once the write rate stayed at zero (AOF-only staleness)', () => {
    const state = createForkMemoryState();
    const args = { usedMemoryRss: 13 * GB, rdbLastCowSize: 0.5 * GB } as const;
    // High write rate → fires WARNING and is acknowledged.
    const warn = evaluateForkMemoryRisk(
      state,
      input({ ...args, writeRatePerSec: FORK_PROJECT_WRITE_RATE_PER_SEC + 1, timestamp: base }),
    );
    expect(warn!.level).toBe('warning');
    acknowledgeForkMemoryFinding(state, warn!);
    // Writes stop (rate → 0): the projected gate opens false and re-arms, unlike
    // the old cumulative counter that stayed above threshold forever.
    for (const after of [1000, 1000 + FORK_REARM_MS]) {
      expect(
        evaluateForkMemoryRisk(
          state,
          input({ ...args, writeRatePerSec: 0, timestamp: base + after }),
        ),
      ).toBeNull();
    }
    expect(state.ackedLevel).toBe('none');
    // A fresh write burst then re-fires the WARNING.
    const again = evaluateForkMemoryRisk(
      state,
      input({ ...args, writeRatePerSec: FORK_PROJECT_WRITE_RATE_PER_SEC + 1, timestamp: base + 2000 + FORK_REARM_MS }),
    );
    expect(again).not.toBeNull();
    expect(again!.level).toBe('warning');
  });

  it('projects an AOF-only deployment from aof_last_cow_size (no RDB COW history)', () => {
    const state = createForkMemoryState();
    // AOF-only: rdb_last_cow_size is 0/absent but the last AOF rewrite's COW is
    // the estimator for the next fork.
    const finding = evaluateForkMemoryRisk(
      state,
      input({
        usedMemoryRss: 13 * GB,
        rdbLastCowSize: 0,
        aofLastCowSize: 0.5 * GB,
        writeRatePerSec: FORK_PROJECT_WRITE_RATE_PER_SEC + 1,
      }),
    );
    expect(finding).not.toBeNull();
    expect(finding!.level).toBe('warning');
    expect(finding!.kind).toBe('projected-fork-oom');
  });

  it('surfaces a live WARNING even after a projected WARNING was acknowledged (kind-aware)', () => {
    const state = createForkMemoryState();
    // Idle + high write rate projects a WARNING; acknowledge it.
    const projected = evaluateForkMemoryRisk(
      state,
      input({
        usedMemoryRss: 13 * GB,
        rdbLastCowSize: 0.5 * GB,
        writeRatePerSec: FORK_PROJECT_WRITE_RATE_PER_SEC + 1,
        timestamp: base,
      }),
    );
    expect(projected!.kind).toBe('projected-fork-oom');
    acknowledgeForkMemoryFinding(state, projected!);
    // A real BGSAVE now makes the LIVE risk active at WARNING (13.2/16 = 82.5%).
    // Even though the level is still 'warning', the live kind outranks the
    // projected one, so the imminent-danger alert must not be masked (finding #2).
    const live = evaluateForkMemoryRisk(
      state,
      input({
        bgsaveInProgress: true,
        usedMemoryRss: 13 * GB,
        currentCowSize: 0.2 * GB,
        timestamp: base + 1000,
      }),
    );
    expect(live).not.toBeNull();
    expect(live!.level).toBe('warning');
    expect(live!.kind).toBe('live-cow-oom');
  });

  it('does NOT treat read traffic as write pressure (high ops/sec, low changes)', () => {
    const state = createForkMemoryState();
    // Read-heavy: a prior COW footprint and high RSS, but writes (the only
    // signal that grows changes_since_last_save) are low — must not project.
    const finding = evaluateForkMemoryRisk(
      state,
      input({ usedMemoryRss: 13 * GB, rdbLastCowSize: 0.5 * GB, writeRatePerSec: 10 }),
    );
    expect(finding).toBeNull();
  });

  it('does NOT project when write pressure is low even if the next fork would be large', () => {
    const state = createForkMemoryState();
    const finding = evaluateForkMemoryRisk(
      state,
      input({ usedMemoryRss: 13 * GB, rdbLastCowSize: 0.5 * GB, writeRatePerSec: 10 }),
    );
    expect(finding).toBeNull();
  });

  it('does NOT project without a real basis (no rdb or aof last COW)', () => {
    const state = createForkMemoryState();
    const finding = evaluateForkMemoryRisk(
      state,
      input({
        usedMemoryRss: 15 * GB,
        rdbLastCowSize: 0,
        aofLastCowSize: 0,
        writeRatePerSec: FORK_PROJECT_WRITE_RATE_PER_SEC + 1,
      }),
    );
    expect(finding).toBeNull();
  });

  it('does NOT project when the next fork stays under safe headroom', () => {
    const state = createForkMemoryState();
    // 4GB + 0.5GB = 4.5/16 = 28% → under the warning fraction.
    const finding = evaluateForkMemoryRisk(
      state,
      input({
        usedMemoryRss: 4 * GB,
        rdbLastCowSize: 0.5 * GB,
        writeRatePerSec: FORK_PROJECT_WRITE_RATE_PER_SEC + 1,
      }),
    );
    expect(finding).toBeNull();
  });

  it('cannot assess without total_system_memory (live path returns null)', () => {
    const state = createForkMemoryState();
    const finding = evaluateForkMemoryRisk(
      state,
      input({
        bgsaveInProgress: true,
        usedMemoryRss: 14 * GB,
        currentCowSize: 4 * GB,
        totalSystemMemory: null,
      }),
    );
    expect(finding).toBeNull();
  });

  it('cannot assess without total_system_memory (projected path returns null)', () => {
    const state = createForkMemoryState();
    const finding = evaluateForkMemoryRisk(
      state,
      input({
        usedMemoryRss: 14 * GB,
        rdbLastCowSize: 4 * GB,
        writeRatePerSec: FORK_PROJECT_WRITE_RATE_PER_SEC + 1,
        totalSystemMemory: null,
      }),
    );
    expect(finding).toBeNull();
  });

  it('appends a slow-fork note when latest_fork_usec is large', () => {
    const state = createForkMemoryState();
    const finding = evaluateForkMemoryRisk(
      state,
      input({
        bgsaveInProgress: true,
        usedMemoryRss: 14 * GB,
        currentCowSize: 1 * GB,
        latestForkUsec: SLOW_FORK_USEC + 300_000, // 0.8s
      }),
    );
    expect(finding!.message).toContain('latest_fork_usec');
    expect(finding!.message).toContain('THP');
  });

  it('omits the slow-fork note when the fork was fast', () => {
    const state = createForkMemoryState();
    const finding = evaluateForkMemoryRisk(
      state,
      input({
        bgsaveInProgress: true,
        usedMemoryRss: 14 * GB,
        currentCowSize: 1 * GB,
        latestForkUsec: 20_000,
      }),
    );
    expect(finding!.message).not.toContain('latest_fork_usec');
  });

  describe('hysteresis', () => {
    const liveWarn = (ts: number): ForkMemoryInput =>
      input({ bgsaveInProgress: true, usedMemoryRss: 13 * GB, currentCowSize: 0.2 * GB, timestamp: ts });
    const liveCrit = (ts: number): ForkMemoryInput =>
      input({ bgsaveInProgress: true, usedMemoryRss: 14 * GB, currentCowSize: 1 * GB, timestamp: ts });
    const idle = (ts: number): ForkMemoryInput => input({ timestamp: ts });

    it('does not repeat the same level once acknowledged, until it drops and re-arms', () => {
      const state = createForkMemoryState();

      const first = evaluateForkMemoryRisk(state, liveWarn(base));
      expect(first!.level).toBe('warning');
      acknowledgeForkMemoryFinding(state, first!);

      // Still warning next poll → suppressed.
      expect(evaluateForkMemoryRisk(state, liveWarn(base + 1000))).toBeNull();

      // Escalation to critical still fires.
      const crit = evaluateForkMemoryRisk(state, liveCrit(base + 2000));
      expect(crit!.level).toBe('critical');
      acknowledgeForkMemoryFinding(state, crit!);
      expect(evaluateForkMemoryRisk(state, liveCrit(base + 3000))).toBeNull();

      // Risk recedes (save ended / headroom recovered) and stays lower → re-arm.
      expect(evaluateForkMemoryRisk(state, idle(base + 4000))).toBeNull();
      expect(evaluateForkMemoryRisk(state, idle(base + 4000 + FORK_REARM_MS))).toBeNull();

      // A fresh warning after the drop fires again.
      const reArmed = evaluateForkMemoryRisk(state, liveWarn(base + 5000 + FORK_REARM_MS));
      expect(reArmed!.level).toBe('warning');
    });

    // What evaluateForkMemoryRisk raises over the reads, each one acknowledged.
    const raised = (reads: ForkMemoryInput[], state = createForkMemoryState()) =>
      reads.flatMap((read) => {
        const finding = evaluateForkMemoryRisk(state, read);
        if (finding) acknowledgeForkMemoryFinding(state, finding);
        return finding ? [`${finding.level} ${finding.kind}`] : [];
      });
    const MINUTE = 60_000;

    it('raises a node that stays at risk once, though it reads none between its saves', () => {
      const reads = Array.from({ length: 120 }, (_, minute) =>
        (minute % 3 === 0 ? liveCrit : idle)(base + minute * MINUTE),
      );
      expect(raised(reads)).toEqual(['critical live-cow-oom']);
    });

    it('raises the projected risk once while the write rate moves around the gate', () => {
      const reads = Array.from({ length: 120 }, (_, minute) =>
        input({
          usedMemoryRss: 13 * GB,
          rdbLastCowSize: 0.5 * GB,
          writeRatePerSec: FORK_PROJECT_WRITE_RATE_PER_SEC + (minute % 2 === 0 ? 1 : -1),
          timestamp: base + minute * MINUTE,
        }),
      );
      expect(raised(reads)).toEqual(['warning projected-fork-oom']);
    });

    it('starts the 30 minutes over when the risk comes back', () => {
      const state = createForkMemoryState();
      const back = base + 29 * MINUTE;
      raised([liveWarn(base), idle(base + 1000), liveWarn(back), idle(back + 1000)], state);
      expect(raised([liveWarn(back + FORK_REARM_MS)], state)).toEqual([]);
    });

    it('re-arms to the highest severity read during the 30 minutes', () => {
      const state = createForkMemoryState();
      raised([liveCrit(base), idle(base + 1000), liveWarn(base + 2000)], state);
      raised([idle(base + 1000 + FORK_REARM_MS)], state);
      expect(state).toMatchObject({ ackedLevel: 'warning', ackedKind: 'live-cow-oom' });
      const later = base + 2000 + FORK_REARM_MS;
      expect(raised([liveWarn(later), liveCrit(later + 1000)], state)).toEqual([
        'critical live-cow-oom',
      ]);
    });

    it('reads the level of now, not the one it holds', () => {
      const state = createForkMemoryState();
      raised([liveCrit(base)], state);
      expect(state.level).toBe('critical');
      raised([idle(base + 1000)], state);
      expect(state).toMatchObject({ level: 'none', ackedLevel: 'critical' });
    });

    it('re-arms at the first lower read once the user resolved the event', () => {
      const state = createForkMemoryState();
      const crit = evaluateForkMemoryRisk(state, liveCrit(base));
      acknowledgeForkMemoryFinding(state, crit!, 'e-1');

      noteForkEventResolved(state, 'another');
      expect(raised([idle(base + 1000), liveCrit(base + 2000)], state)).toEqual([]);

      noteForkEventResolved(state, 'e-1');
      // The same save, still at CRITICAL: the user has just seen it.
      expect(raised([liveCrit(base + 3000)], state)).toEqual([]);
      expect(raised([idle(base + 4000), liveCrit(base + 5000)], state)).toEqual([
        'critical live-cow-oom',
      ]);
      // That one is open again, so the next save raises nothing.
      expect(raised([idle(base + 6000), liveCrit(base + 7000)], state)).toEqual([]);
    });

    it('raises a node that stays at WARNING after its CRITICAL event was resolved', () => {
      const state = createForkMemoryState();
      const crit = evaluateForkMemoryRisk(state, liveCrit(base))!;
      acknowledgeForkMemoryFinding(state, crit, 'crit');
      noteForkEventResolved(state, 'crit');

      // The same save drops to WARNING, which the user has just seen.
      expect(raised([liveWarn(base + 1000)], state)).toEqual([]);
      const reads = Array.from({ length: 60 }, (_, minute) =>
        (minute % 3 === 1 ? liveWarn : idle)(base + (minute + 1) * MINUTE),
      );
      expect(raised(reads, state)).toEqual(['warning live-cow-oom']);
    });

    it('raises the next save when the events of both levels were given up', () => {
      const state = createForkMemoryState();
      acknowledgeForkMemoryFinding(state, evaluateForkMemoryRisk(state, liveWarn(base))!, 'warn');
      const crit = evaluateForkMemoryRisk(state, liveCrit(base + 1000))!;
      const rearm = forkMemoryRearm(state);
      acknowledgeForkMemoryFinding(state, crit, 'crit');
      rearm();

      expect(raised([idle(base + 2000), liveWarn(base + 3000)], state)).toEqual([
        'warning live-cow-oom',
      ]);
    });

    it('raises a WARNING save read right after a CRITICAL event was resolved between saves', () => {
      const state = createForkMemoryState();
      const crit = evaluateForkMemoryRisk(state, liveCrit(base))!;
      acknowledgeForkMemoryFinding(state, crit, 'crit');
      raised([idle(base + 1000)], state);
      noteForkEventResolved(state, 'crit');

      expect(raised([liveWarn(base + 2000)], state)).toEqual(['warning live-cow-oom']);
    });

    it('is back to the earlier event when the save of a higher one is given up', () => {
      const state = createForkMemoryState();
      acknowledgeForkMemoryFinding(state, evaluateForkMemoryRisk(state, liveWarn(base))!, 'warn');
      const crit = evaluateForkMemoryRisk(state, liveCrit(base + 1000))!;
      const rearm = forkMemoryRearm(state);
      acknowledgeForkMemoryFinding(state, crit, 'crit');
      rearm();

      noteForkEventResolved(state, 'warn');
      expect(raised([idle(base + 2000), liveWarn(base + 3000)], state)).toEqual([
        'warning live-cow-oom',
      ]);
    });

    it('raises the next save when the event was resolved between two saves', () => {
      const state = createForkMemoryState();
      const crit = evaluateForkMemoryRisk(state, liveCrit(base));
      acknowledgeForkMemoryFinding(state, crit!, 'e-1');
      raised([idle(base + 1000)], state);
      noteForkEventResolved(state, 'e-1');
      expect(raised([liveCrit(base + 2000)], state)).toEqual(['critical live-cow-oom']);
    });

    it('re-returns an un-acknowledged finding on the next poll', () => {
      const state = createForkMemoryState();
      const first = evaluateForkMemoryRisk(state, liveCrit(base));
      expect(first!.level).toBe('critical');
      // Simulate a failed emit: do NOT acknowledge.
      const second = evaluateForkMemoryRisk(state, liveCrit(base + 1000));
      expect(second).not.toBeNull();
      expect(second!.level).toBe('critical');
    });

    it('de-escalates critical to warning and re-alerts on a later re-escalation', () => {
      const state = createForkMemoryState();
      const crit = evaluateForkMemoryRisk(state, liveCrit(base));
      acknowledgeForkMemoryFinding(state, crit!);

      // Drops to warning (still elevated but below critical) → re-arm at warning.
      expect(evaluateForkMemoryRisk(state, liveWarn(base + 1000))).toBeNull();
      expect(evaluateForkMemoryRisk(state, liveWarn(base + 1000 + FORK_REARM_MS))).toBeNull();

      // Back up to critical → fires again.
      const reCrit = evaluateForkMemoryRisk(state, liveCrit(base + 2000 + FORK_REARM_MS));
      expect(reCrit!.level).toBe('critical');
    });
  });

  describe('under a memory limit', () => {
    const MiB = 1024 * 1024;
    // A 768 MiB container on a host with 7.72 GiB: INFO reports the host's RAM.
    const HOST = 8_287_539_200;
    const LIMIT = 768 * MiB;
    const explicit = { bytes: LIMIT, basis: 'explicit' as const };
    const save = (cowMiB: number, over: Partial<ForkMemoryInput> = {}) =>
      input({
        bgsaveInProgress: true,
        usedMemory: 500 * MiB,
        usedMemoryRss: 500 * MiB,
        currentCowSize: cowMiB * MiB,
        totalSystemMemory: HOST,
        ...over,
      });
    const projected = (over: Partial<ForkMemoryInput> = {}) =>
      input({
        usedMemory: 500 * MiB,
        usedMemoryRss: 500 * MiB,
        rdbLastCowSize: 150 * MiB,
        writeRatePerSec: 1000,
        totalSystemMemory: HOST,
        ...over,
      });
    const evaluate = (each: ForkMemoryInput) =>
      evaluateForkMemoryRisk(createForkMemoryState(), each);

    it('stays quiet against the host memory alone, as before', () => {
      expect(evaluate(save(150))).toBeNull();
      expect(evaluate(save(200))).toBeNull();
      expect(evaluate(projected())).toBeNull();
    });

    it('warns when a live save projects 84.6% of the limit', () => {
      const finding = evaluate(save(150, { memoryLimit: explicit }));

      expect(finding).toMatchObject({
        level: 'warning',
        kind: 'live-cow-oom',
        limitBytes: LIMIT,
        basis: 'explicit',
      });
      expect(finding!.projectedFraction).toBeCloseTo(650 / 768, 5);
    });

    it('is critical when a live save projects 91.1% of the limit', () => {
      const finding = evaluate(save(200, { memoryLimit: explicit }));

      expect(finding).toMatchObject({ level: 'critical', kind: 'live-cow-oom' });
      expect(finding!.projectedFraction).toBeCloseTo(700 / 768, 5);
    });

    it('warns for the projected next fork against the limit', () => {
      const finding = evaluate(projected({ memoryLimit: explicit }));

      expect(finding).toMatchObject({
        level: 'warning',
        kind: 'projected-fork-oom',
        limitBytes: LIMIT,
        basis: 'explicit',
      });
      expect(finding!.projectedFraction).toBeCloseTo(650 / 768, 5);
    });

    it('stays quiet at 15.6% of the limit', () => {
      const low = save(20, {
        usedMemory: 100 * MiB,
        usedMemoryRss: 100 * MiB,
        memoryLimit: explicit,
      });

      expect(evaluate(low)).toBeNull();
    });

    it('counts the peak once: RSS plus COW, whatever it is divided by', () => {
      const onHost = evaluate(save(150, { totalSystemMemory: LIMIT }));
      const onLimit = evaluate(save(150, { memoryLimit: explicit }));

      expect(onLimit!.projectedFraction).toBe(onHost!.projectedFraction);
    });

    it.each([
      ['explicit', "the connection's memory limit (768MB)"],
      ['platform', "the platform's memory limit (768MB)"],
    ] as const)('names a limit of basis %s in the finding', (basis, text) => {
      const limit = { bytes: LIMIT, basis };
      const live = evaluate(save(150, { memoryLimit: limit }));
      const next = evaluate(projected({ memoryLimit: limit }));

      for (const finding of [live, next]) {
        expect(finding!.basis).toBe(basis);
        expect(finding!.message).toContain(`of ${text}`);
        expect(finding!.message).toContain(
          "Raise the container's or pod's memory limit, or lower maxmemory,",
        );
        expect(finding!.message).not.toContain('Raise the memory limit');
        expect(finding!.message).not.toContain('total system memory');
        expect(finding!.message).not.toContain('vm.overcommit_memory');
      }
      expect(live!.message).toContain('past the limit');
    });

    it('names total system memory when no limit is known', () => {
      const finding = evaluate(save(150, { totalSystemMemory: LIMIT }));

      expect(finding).toMatchObject({ basis: 'host', limitBytes: LIMIT });
      expect(finding!.message).toContain('of total system memory (768MB)');
      expect(finding!.message).toContain('vm.overcommit_memory=1');
      expect(finding!.message).toContain('past available RAM');
    });

    it('judges against the limit when total_system_memory is not reported', () => {
      const finding = evaluate(save(150, { totalSystemMemory: null, memoryLimit: explicit }));

      expect(finding).toMatchObject({ level: 'warning', basis: 'explicit' });
    });

    it('judges against the host memory when the limit is above it', () => {
      const finding = evaluate(
        save(150, { totalSystemMemory: LIMIT, memoryLimit: { bytes: HOST, basis: 'explicit' } }),
      );

      expect(finding).toMatchObject({ level: 'warning', basis: 'host', limitBytes: LIMIT });
    });

    it('keeps the host wording and advice when the limit is the whole host memory', () => {
      const finding = evaluate(
        save(150, { totalSystemMemory: LIMIT, memoryLimit: { bytes: LIMIT, basis: 'explicit' } }),
      );

      expect(finding).toMatchObject({ level: 'warning', basis: 'host', limitBytes: LIMIT });
      expect(finding!.message).toContain('of total system memory (768MB)');
      expect(finding!.message).toContain('vm.overcommit_memory=1');
    });

    it('names the value to raise after what the peak was judged against', () => {
      expect(forkLimitSetting('host')).toBe('total_system_memory');
      expect(forkLimitSetting('explicit')).toBe('container_memory_limit');
      expect(forkLimitSetting('platform')).toBe('container_memory_limit');
    });

    it('escalates a node already acknowledged on the host basis once a limit is set', () => {
      const state = createForkMemoryState();
      expect(evaluateForkMemoryRisk(state, save(200))).toBeNull();

      const finding = evaluateForkMemoryRisk(state, save(200, { memoryLimit: explicit }));

      expect(finding).toMatchObject({ level: 'critical', basis: 'explicit' });
    });
  });
});
