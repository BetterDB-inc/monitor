import type { PlacementStep, PlacementStepJob } from '@betterdb/shared';
import {
  PLACEMENT_EXPORT_OVERRUN_HOLD_MS,
  PLACEMENT_EXPORT_RATE_ASSUMED,
  classifyExportFailure,
  effectiveExportLimit,
  exportBufferBlockers,
  exportFieldsOf,
  exportLimitFrom,
  exportRateOf,
  forecastExportBuffer,
  mergeExportFields,
  overrunSentence,
  timedSnapshot,
  type ExportBufferLimit,
  type ExportRate,
  type PlacementExportFacts,
} from '../placement-export-buffer';

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const DEFAULT_LIMIT: ExportBufferLimit = {
  hardBytes: 256 * MIB,
  softBytes: 64 * MIB,
  softSeconds: 60,
};
const RATE: ExportRate = { bytesPerSecond: 32 * MIB, measured: true, steps: 3 };
const ASSUMED: ExportRate = { bytesPerSecond: 32 * MIB, measured: false, steps: 0 };
const NOW = Date.UTC(2026, 0, 10, 12);

describe('effectiveExportLimit', () => {
  it('raises a non-zero hard limit below repl-backlog-size to it and leaves the soft limit as set', () => {
    const limit = effectiveExportLimit(
      { hardBytes: 8 * MIB, softBytes: 4 * MIB, softSeconds: 60 },
      16 * MIB,
    );
    expect(limit).toEqual({ hardBytes: 16 * MIB, softBytes: 4 * MIB, softSeconds: 60 });
  });

  it('leaves limits at or above the backlog alone', () => {
    expect(effectiveExportLimit(DEFAULT_LIMIT, 1 * MIB)).toEqual(DEFAULT_LIMIT);
    expect(effectiveExportLimit(DEFAULT_LIMIT, null)).toEqual(DEFAULT_LIMIT);
  });

  it('keeps 0 (unlimited) at 0', () => {
    const limit = effectiveExportLimit({ hardBytes: 0, softBytes: 0, softSeconds: 0 }, 16 * MIB);
    expect(limit).toEqual({ hardBytes: 0, softBytes: 0, softSeconds: 0 });
  });
});

describe('exportLimitFrom', () => {
  const full = 'normal 0 0 0 slave 268435456 67108864 60 pubsub 33554432 8388608 60';

  it('reads the slave class from a full CONFIG GET value', () => {
    expect(exportLimitFrom(full, null)).toEqual(DEFAULT_LIMIT);
  });

  it('reads the replica spelling', () => {
    expect(exportLimitFrom(full.replace('slave', 'replica'), null)).toEqual(DEFAULT_LIMIT);
  });

  it('returns null for garbage or nothing', () => {
    expect(exportLimitFrom('nonsense', null)).toBeNull();
    expect(exportLimitFrom(null, null)).toBeNull();
  });
});

const timed = (
  bytesEstimated: number,
  snapshotMs: number | undefined,
  endedAt: number | null,
): Pick<PlacementStep, 'bytesEstimated' | 'startedAt' | 'endedAt' | 'job'> => ({
  bytesEstimated,
  startedAt: endedAt === null ? null : endedAt - 100_000,
  endedAt,
  job: snapshotMs === undefined ? null : { state: 'succeeded', snapshotMs },
});

describe('exportRateOf', () => {
  it('assumes a rate until a snapshot is timed', () => {
    expect(exportRateOf([])).toEqual({
      bytesPerSecond: PLACEMENT_EXPORT_RATE_ASSUMED,
      measured: false,
      steps: 0,
    });
    expect(exportRateOf([timed(GIB, undefined, 1000)]).measured).toBe(false);
  });

  it('ignores snapshots shorter than 10 seconds and zero-byte steps', () => {
    const rate = exportRateOf([timed(GIB, 9_999, 1000), timed(0, 60_000, 2000)]);
    expect(rate.measured).toBe(false);
  });

  it('ignores a snapshot marked as untimed', () => {
    const step = timed(GIB, 60_000, 1000);
    const untimed = { ...step, job: { ...step.job!, snapshotUntimed: true as const } };

    expect(exportRateOf([untimed]).measured).toBe(false);
  });

  it('takes the median of the newest 5 by end time', () => {
    const steps = [
      timed(100 * MIB, 100_000, 1), // 1 MiB/s, too old
      ...[10, 20, 30, 40, 50].map((mibPerSecond, i) =>
        timed(mibPerSecond * 100 * MIB, 100_000, 100 + i),
      ),
    ];
    const rate = exportRateOf(steps);
    expect(rate.steps).toBe(5);
    expect(rate.measured).toBe(true);
    expect(rate.bytesPerSecond).toBe(30 * MIB);
  });
});

describe('forecastExportBuffer', () => {
  const forecast = (stepBytes: number, writeBytesPerSecond: number, limit = DEFAULT_LIMIT) =>
    forecastExportBuffer({ stepBytes, writeBytesPerSecond, limit, rate: RATE });

  it('does not breach a small step with light writes', () => {
    const result = forecast(GIB, 1 * MIB);
    expect(result.breach).toBe('none');
    expect(result.peakBytes).toBe(32 * MIB);
  });

  it('allows a peak over the soft limit that drains inside its seconds', () => {
    const result = forecast(GIB, 4 * MIB);
    expect(result.breach).toBe('none');
    expect(result.peakBytes).toBe(128 * MIB);
    expect(result.secondsOverSoft).toBeGreaterThan(15);
    expect(result.secondsOverSoft).toBeLessThan(25);
  });

  it('breaches the hard limit', () => {
    const result = forecast(4 * GIB, 4 * MIB);
    expect(result.breach).toBe('hard');
    expect(result.peakBytes).toBe(512 * MIB);
    expect(result.neededBytes).toBe(641 * MIB);
  });

  it('stays under its own recommended limit, over the whole table', () => {
    const table: Array<[number, number]> = [
      [GIB, 1 * MIB],
      [GIB, 4 * MIB],
      [4 * GIB, 4 * MIB],
      [0.2 * GIB, 2 * MIB],
      [8 * GIB, 6 * MIB],
    ];
    for (const [step, writes] of table) {
      const needed = forecast(step, writes).neededBytes;
      const limit = { hardBytes: needed, softBytes: needed, softSeconds: 60 };
      expect(forecast(step, writes, limit).breach).toBe('none');
    }
  });

  it('breaches the soft limit when the hard limit was floored to the backlog', () => {
    const limit = effectiveExportLimit(
      { hardBytes: 256 * MIB, softBytes: 8 * MIB, softSeconds: 60 },
      128 * MIB,
    );
    const slow = { bytesPerSecond: 1 * MIB * 2, measured: true, steps: 3 };
    const result = forecastExportBuffer({
      stepBytes: 96 * 2 * MIB,
      writeBytesPerSecond: 1 * MIB,
      limit,
      rate: slow,
    });
    expect(limit.softBytes).toBe(8 * MIB);
    expect(result.breach).toBe('soft');
  });

  it('breaches when the snapshot never drains the writes', () => {
    const result = forecast(2 * GIB, 40 * MIB);
    expect(result.breach).toBe('hard');
    expect(result.secondsOverSoft).toBe(Infinity);
  });

  it('does not breach a small step', () => {
    expect(forecast(0.2 * GIB, 2 * MIB).breach).toBe('none');
  });

  it('breaches the soft limit alone when the peak stays over it long enough', () => {
    const limit = { hardBytes: 0, softBytes: 64 * MIB, softSeconds: 10 };
    const result = forecast(2 * GIB, 8 * MIB, limit);
    expect(result.secondsOverSoft).toBeGreaterThan(8);
    expect(result.breach).toBe('soft');
  });

  it('breaches a soft limit alone when the writes outrun the snapshot, however low the peak', () => {
    const limit = { hardBytes: 0, softBytes: 64 * MIB, softSeconds: 60 };

    expect(forecast(32 * MIB, 40 * MIB, limit).breach).toBe('soft');
    // As fast as the snapshot: the buffer stops growing, under the soft limit.
    expect(forecast(32 * MIB, 32 * MIB, limit).breach).toBe('none');
  });

  it('never breaches with no limits', () => {
    const limit = { hardBytes: 0, softBytes: 0, softSeconds: 0 };
    expect(forecast(8 * GIB, 100 * MIB, limit).breach).toBe('none');
  });
});

describe('exportBufferBlockers', () => {
  const facts = (over: Partial<PlacementExportFacts> = {}): PlacementExportFacts => ({
    sourceAddr: 'a:7000',
    sourceShardId: 'a',
    limit: DEFAULT_LIMIT,
    rate: RATE,
    sourceWriteBytesPerSecond: 100 * MIB,
    overrun: null,
    moves: [{ targetShardId: 'b', slots: 100, bytes: 4 * GIB, writeBytesPerSecond: 4 * MIB }],
    ...over,
  });

  it('blocks a measured breach and names the limit it needs', () => {
    const { blockers, warnings } = exportBufferBlockers(facts(), NOW);
    expect(warnings).toEqual([]);
    expect(blockers).toHaveLength(1);
    expect(blockers[0]).toMatchObject({ kind: 'export_buffer', scope: 'source', nodeId: 'a' });
    expect(blockers[0].detail).toContain('Moving 100 slots off a:7000');
    expect(blockers[0].detail).toContain('(measured on this cluster)');
    expect(blockers[0].detail).toContain(
      'hard limit of client-output-buffer-limit replica (256 MiB)',
    );
    expect(blockers[0].detail).toContain('at least 641 MiB');
  });

  const ingress = (mibPerSecond: number) => ({
    moves: [
      { targetShardId: 'b', slots: 100, bytes: 4 * GIB, writeBytesPerSecond: mibPerSecond * MIB },
    ],
  });

  it('holds nothing for ingress with a still write stream: it is all reads', () => {
    const answer = exportBufferBlockers(
      facts({ ...ingress(8), sourceWriteBytesPerSecond: 0 }),
      NOW,
    );

    expect(answer).toEqual({ blockers: [], warnings: [] });
  });

  it('only warns on ingress while the write stream is not measured', () => {
    const { blockers, warnings } = exportBufferBlockers(
      facts({ ...ingress(8), sourceWriteBytesPerSecond: null }),
      NOW,
    );

    expect(blockers).toEqual([]);
    expect(warnings[0].kind).toBe('export_buffer_warming');
    expect(warnings[0].detail).toContain('The write stream of a:7000 is not measured yet');
    expect(warnings[0].detail).toContain(
      'Auto waits until the write stream has been read for 30 s.',
    );
  });

  it('names an inactive backlog instead of a warm-up, and points to Approve', () => {
    const { blockers, warnings } = exportBufferBlockers(
      facts({ ...ingress(8), sourceWriteBytesPerSecond: null, sourceWriteStreamUnavailable: true }),
      NOW,
    );

    expect(blockers).toEqual([]);
    expect(warnings.map((each) => each.kind)).toEqual(['export_buffer_unmeasured']);
    expect(warnings[0].detail).toContain('its replication backlog is inactive');
    expect(warnings[0].detail).toContain('approve it in Approve mode');
    expect(warnings[0].detail).not.toContain('Auto waits until');
  });

  it('keeps the estimate warning on an inactive backlog before a snapshot is timed', () => {
    const { warnings } = exportBufferBlockers(
      facts({
        ...ingress(8),
        rate: ASSUMED,
        sourceWriteBytesPerSecond: null,
        sourceWriteStreamUnavailable: true,
      }),
      NOW,
    );

    expect(warnings.map((each) => each.kind)).toEqual(['export_buffer_estimate']);
  });

  it.each([
    [4, 6, 'take 4 MiB/s of writes'],
    [4, 3, 'take 3 MiB/s of writes'],
  ])(
    'forecasts on the smaller of %i MiB/s ingress and a %i MiB/s stream',
    (slots, stream, said) => {
      const { blockers } = exportBufferBlockers(
        facts({ ...ingress(slots), sourceWriteBytesPerSecond: stream * MIB }),
        NOW,
      );

      expect(blockers[0].detail).toContain(said);
    },
  );

  it('only warns on a breach at the assumed rate', () => {
    const { blockers, warnings } = exportBufferBlockers(facts({ rate: ASSUMED }), NOW);
    expect(blockers).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].kind).toBe('export_buffer_estimate');
    expect(warnings[0].detail).toContain('assumed 32 MiB/s');
  });

  it('says the buffer keeps growing when the writes outrun the snapshot', () => {
    const { blockers } = exportBufferBlockers(
      facts({
        moves: [{ targetShardId: 'b', slots: 10, bytes: 2 * GIB, writeBytesPerSecond: 40 * MIB }],
      }),
      NOW,
    );
    expect(blockers[0].detail).toContain('cannot keep up with the writes');
    expect(blockers[0].detail).not.toContain('at least');
    expect(blockers[0].detail).not.toContain('move fewer slots');
  });

  it('judges nothing for a forecast that stays under its limits', () => {
    const { blockers, warnings } = exportBufferBlockers(
      facts({ moves: [{ targetShardId: 'b', slots: 1, bytes: GIB, writeBytesPerSecond: MIB }] }),
      NOW,
    );
    expect([blockers, warnings]).toEqual([[], []]);
  });

  it('warns once and stops when the limit cannot be read', () => {
    const { blockers, warnings } = exportBufferBlockers(facts({ limit: null }), NOW);
    expect(blockers).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].detail).toContain('Could not read client-output-buffer-limit on a:7000');
  });

  it('warns for a move with no write traffic measured, and only for that move', () => {
    const { blockers, warnings } = exportBufferBlockers(
      facts({
        moves: [
          { targetShardId: 'b', slots: 5, bytes: GIB, writeBytesPerSecond: null },
          { targetShardId: 'c', slots: 100, bytes: 4 * GIB, writeBytesPerSecond: 4 * MIB },
        ],
      }),
      NOW,
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0].detail).toContain('slot moving to b');
    expect(blockers).toHaveLength(1);
    expect(blockers[0].detail).toContain('Moving 100 slots');
  });

  describe('after an overrun', () => {
    const quiet = { moves: [] as PlacementExportFacts['moves'] };
    const overrun = (at = NOW - 60 * 60_000) => ({
      at,
      hardBytes: 256 * MIB,
      softBytes: 64 * MIB,
      softSeconds: 60,
      peakBytes: 200 * MIB,
    });
    const held = (over: Partial<PlacementExportFacts>) =>
      exportBufferBlockers(facts({ ...quiet, overrun: overrun(), ...over }), NOW).blockers;

    it('holds moves off the source', () => {
      const blockers = held({});
      expect(blockers).toHaveLength(1);
      expect(blockers[0].kind).toBe('export_buffer');
      expect(blockers[0].detail).toContain('failed 60 minutes ago');
      expect(blockers[0].detail).toContain('(256 MiB)');
      expect(blockers[0].detail).toContain(
        new Date(NOW - 60 * 60_000 + PLACEMENT_EXPORT_OVERRUN_HOLD_MS).toISOString(),
      );
    });

    it('is lifted once both limits are raised past the buffer the step reached', () => {
      const raised = { hardBytes: 1024 * MIB, softBytes: 512 * MIB, softSeconds: 60 };
      expect(held({ limit: raised })).toEqual([]);
    });

    it('is lifted when both limits are disabled', () => {
      expect(held({ limit: { hardBytes: 0, softBytes: 0, softSeconds: 0 } })).toEqual([]);
    });

    it('is lifted when only the soft limit was set and is raised above the peak', () => {
      const failed = { ...overrun(), hardBytes: 0 };
      const raised = { hardBytes: 0, softBytes: 512 * MIB, softSeconds: 60 };
      expect(held({ overrun: failed, limit: raised })).toEqual([]);
    });

    it('still holds when the hard limit is off but a soft limit under the peak remains', () => {
      const failed = { ...overrun(), hardBytes: 0 };
      const same = { hardBytes: 0, softBytes: 64 * MIB, softSeconds: 60 };
      expect(held({ overrun: failed, limit: same })).toHaveLength(1);
    });

    it('holds when only the hard limit is raised and the soft limit is still under the peak', () => {
      const limit = { hardBytes: 1024 * MIB, softBytes: 64 * MIB, softSeconds: 60 };
      expect(held({ limit })).toHaveLength(1);
    });

    it('holds while the limit is unchanged or lower', () => {
      expect(held({})).toHaveLength(1);
      expect(held({ limit: { ...DEFAULT_LIMIT, hardBytes: 128 * MIB } })).toHaveLength(1);
    });

    it('without a peak, lifts when every active limit is raised and holds when they are the same', () => {
      const noPeak = { ...overrun(), peakBytes: null };
      const raised = { hardBytes: 512 * MIB, softBytes: 128 * MIB, softSeconds: 60 };
      expect(held({ overrun: noPeak, limit: raised })).toEqual([]);
      expect(held({ overrun: noPeak, limit: DEFAULT_LIMIT })).toHaveLength(1);
    });

    it('holds on unchanged limits however small the sampled peak was', () => {
      const sampled = { ...overrun(), peakBytes: 10 * MIB };

      expect(held({ overrun: sampled })).toHaveLength(1);
    });

    it('holds when the limits are raised but not past the peak with headroom', () => {
      const limit = { hardBytes: 240 * MIB, softBytes: 128 * MIB, softSeconds: 60 };

      expect(held({ limit })).toHaveLength(1);
    });

    it('holds when the limits it failed on could not be read, until both are disabled', () => {
      const unread = { ...overrun(), hardBytes: null, softBytes: null, softSeconds: null };

      expect(held({ overrun: unread })).toHaveLength(1);
      expect(
        held({ overrun: unread, limit: { hardBytes: 0, softBytes: 0, softSeconds: 0 } }),
      ).toEqual([]);
    });

    it('holds with neither the failed limits nor a peak, whatever the limits read now', () => {
      const bare = { at: NOW - 60_000, hardBytes: null, peakBytes: null };

      expect(held({ overrun: bare })).toHaveLength(1);
      expect(
        held({ overrun: bare, limit: { hardBytes: 0, softBytes: 0, softSeconds: 0 } }),
      ).toEqual([]);
    });

    it('lifts when a raised soft limit and the unchanged hard limit both clear the peak', () => {
      const failed = { ...overrun(), peakBytes: 80 * MIB };

      expect(held({ overrun: failed, limit: { ...DEFAULT_LIMIT, softBytes: 128 * MIB } })).toEqual(
        [],
      );
      expect(
        held({ overrun: failed, limit: { ...DEFAULT_LIMIT, softBytes: 90 * MIB } }),
      ).toHaveLength(1);
    });

    it('holds when anything was lowered, even if the rest clears the peak', () => {
      const failed = { ...overrun(), peakBytes: 10 * MIB };

      expect(
        held({ overrun: failed, limit: { ...DEFAULT_LIMIT, hardBytes: 128 * MIB } }),
      ).toHaveLength(1);
      expect(held({ overrun: failed, limit: { ...DEFAULT_LIMIT, softSeconds: 1 } })).toHaveLength(
        1,
      );
    });

    it('without a peak, holds when only the soft limit is raised', () => {
      const noPeak = { ...overrun(), peakBytes: null };

      expect(
        held({ overrun: noPeak, limit: { ...DEFAULT_LIMIT, softBytes: 128 * MIB } }),
      ).toHaveLength(1);
    });

    it('holds when the limit cannot be read', () => {
      const { blockers, warnings } = exportBufferBlockers(
        facts({ ...quiet, overrun: overrun(), limit: null }),
        NOW,
      );
      expect(blockers).toHaveLength(1);
      expect(warnings).toHaveLength(1);
    });

    it('expires after 24 hours', () => {
      const old = overrun(NOW - PLACEMENT_EXPORT_OVERRUN_HOLD_MS - 1);
      expect(exportBufferBlockers(facts({ ...quiet, overrun: old }), NOW).blockers).toEqual([]);
    });
  });
});

describe('exportFieldsOf', () => {
  it('keeps only the export fields that are set', () => {
    const job: PlacementStepJob = {
      jobName: 'j',
      state: 'running',
      exportPeakBytes: 5,
      snapshotMs: 20_000,
    };
    expect(exportFieldsOf(job)).toEqual({ exportPeakBytes: 5, snapshotMs: 20_000 });
    expect(exportFieldsOf(null)).toEqual({});
  });
});

describe('timedSnapshot', () => {
  const before = (over: Partial<PlacementStepJob> = {}) => ({
    job: { state: 'running', ...over },
  });
  const running = (job: ReturnType<typeof before>, phase: string | undefined, now: number) =>
    timedSnapshot(job, phase, 'running', now, now);

  it('starts the clock at the last read before the snapshot', () => {
    expect(running(before(), 'waiting-to-snapshot', 5_000)).toEqual({ snapshotStartAfter: 5_000 });
    expect(running(before({ snapshotStartAfter: 5_000 }), 'snapshotting', 10_000)).toEqual({
      snapshotStartedAt: 5_000,
    });
    expect(running(before({ snapshotStartedAt: 5_000 }), 'replicating', 45_000)).toEqual({
      snapshotEndedAt: 45_000,
      snapshotMs: 40_000,
    });
  });

  it('never times a snapshot whose start was not seen', () => {
    expect(running(before(), 'snapshotting', 5_000)).toEqual({ snapshotUntimed: true });
    expect(running(before(), 'replicating', 5_000)).toEqual({ snapshotUntimed: true });
    expect(timedSnapshot(before(), undefined, 'done', 5_000, 5_000)).toEqual({
      snapshotUntimed: true,
    });
  });

  it('never times a job that vanished from snapshotting, as in the wait for slot ownership', () => {
    const started = before({ snapshotStartedAt: 1_000 });

    expect(running(started, undefined, 11_000)).toEqual({});
    expect(timedSnapshot(started, undefined, 'done', 21_000, 21_000)).toEqual({
      snapshotUntimed: true,
    });
  });

  it('does not stamp while still snapshotting or back before it', () => {
    const started = before({ snapshotStartedAt: 1_000 });

    expect(running(started, 'snapshotting', 5_000)).toEqual({});
    expect(running(started, 'connecting', 5_000)).toEqual({});
  });

  it('never stamps twice', () => {
    const timed = before({ snapshotStartedAt: 1_000, snapshotEndedAt: 2_000, snapshotMs: 1_000 });

    expect(running(timed, 'replicating', 9_000)).toEqual({});
  });

  it('is never shorter than the snapshot, wherever it falls between 5 s follows of reads up to 4 s old', () => {
    for (let seed = 0; seed < 200; seed += 1) {
      const start = 1 + ((seed * 7_919) % 20_000);
      const end = start + 5_000 + ((seed * 104_729) % 60_000);
      let job: PlacementStepJob = { state: 'running', snapshotStartAfter: 0 };
      for (let now = 5_000; now <= end + 5_000; now += 5_000) {
        const phase =
          now < start ? 'waiting-to-snapshot' : now < end ? 'snapshotting' : 'replicating';
        const handledAt = now + (seed % 5) * 1_000;
        job = { ...job, ...timedSnapshot({ job }, phase, 'running', handledAt, now) };
      }

      expect(job.snapshotMs).toBeGreaterThanOrEqual(end - start);
    }
  });
});

describe('mergeExportFields', () => {
  it('keeps the higher peak and every field already set', () => {
    const latest: PlacementStepJob = {
      state: 'running',
      exportPeakBytes: 900,
      exportDisconnectsBefore: 4,
      snapshotUntimed: true,
    };

    expect(mergeExportFields(latest, { state: 'failed', exportPeakBytes: 30 })).toEqual({
      state: 'failed',
      exportPeakBytes: 900,
      exportDisconnectsBefore: 4,
      snapshotUntimed: true,
    });
  });

  it('takes a field the new write sets', () => {
    const merged = mergeExportFields(
      { state: 'failed' },
      { state: 'failed', exportChecked: true, exportPeakBytes: 5 },
    );

    expect(merged).toMatchObject({ exportChecked: true, exportPeakBytes: 5 });
  });
});

describe('classifyExportFailure', () => {
  const limit = DEFAULT_LIMIT;

  it('names a risen counter', () => {
    expect(
      classifyExportFailure({
        disconnectsBefore: 2,
        disconnectsAfter: 3,
        peakBytes: 77 * MIB,
        limit,
      }),
    ).toEqual({
      evidence: 'counter',
      hardBytes: 256 * MIB,
      softBytes: 64 * MIB,
      softSeconds: 60,
      peakBytes: 77 * MIB,
    });
  });

  const risen = (peakBytes: number | undefined, over = limit) =>
    classifyExportFailure({ disconnectsBefore: 2, disconnectsAfter: 3, peakBytes, limit: over });

  it('leaves a risen counter unconfirmed while the buffer stayed far from both limits', () => {
    expect(risen(26 * MIB)).toMatchObject({ evidence: 'unconfirmed' });
    expect(risen(0)).toMatchObject({ evidence: 'unconfirmed', peakBytes: 0 });
  });

  it('takes a buffer over the soft limit as corroboration for a soft close', () => {
    const wide = { hardBytes: 1024 * MIB, softBytes: 64 * MIB, softSeconds: 60 };
    expect(risen(200 * MIB, wide)).toMatchObject({ evidence: 'counter' });
  });

  it('keeps the counter evidence when the buffer was never read', () => {
    expect(risen(undefined)).toMatchObject({ evidence: 'counter', peakBytes: null });
  });

  it('is no overrun when the counter was read and did not move, whatever the peak', () => {
    expect(
      classifyExportFailure({
        disconnectsBefore: 2,
        disconnectsAfter: 2,
        peakBytes: 128 * MIB,
        limit,
      }),
    ).toBeNull();
  });

  it('falls back to a peak of at least half the hard limit when the counter is unreadable', () => {
    expect(
      classifyExportFailure({
        disconnectsBefore: 2,
        disconnectsAfter: null,
        peakBytes: 128 * MIB,
        limit,
      }),
    ).toMatchObject({ evidence: 'peak' });
  });

  it('names nothing without either', () => {
    expect(
      classifyExportFailure({
        disconnectsBefore: 2,
        disconnectsAfter: null,
        peakBytes: 127 * MIB,
        limit,
      }),
    ).toBeNull();
    expect(
      classifyExportFailure({
        disconnectsBefore: 0,
        disconnectsAfter: 1,
        peakBytes: undefined,
        limit: null,
      }),
    ).toMatchObject({ evidence: 'unconfirmed', hardBytes: null });
  });

  it('leaves a counter rise unconfirmed when the limit could not be read, whatever the peak', () => {
    expect(
      classifyExportFailure({
        disconnectsBefore: 4,
        disconnectsAfter: 5,
        peakBytes: 1 * MIB,
        limit: null,
      }),
    ).toMatchObject({ evidence: 'unconfirmed', hardBytes: null, peakBytes: 1 * MIB });
  });

  it('uses the peak when the counter before was never read', () => {
    expect(
      classifyExportFailure({
        disconnectsBefore: undefined,
        disconnectsAfter: 9,
        peakBytes: 200 * MIB,
        limit,
      }),
    ).toMatchObject({ evidence: 'peak' });
    expect(
      classifyExportFailure({
        disconnectsBefore: undefined,
        disconnectsAfter: 9,
        peakBytes: undefined,
        limit,
      }),
    ).toBeNull();
  });
});

describe('overrunSentence', () => {
  it('states the counter evidence', () => {
    const text = overrunSentence('a:7000', {
      evidence: 'counter',
      hardBytes: 256 * MIB,
      peakBytes: null,
    });
    expect(text).toContain('passed client-output-buffer-limit replica (256 MiB)');
    expect(text).toContain('client_output_buffer_limit_disconnections rose on a:7000');
    expect(text).toContain('could not be read to confirm');
    expect(
      overrunSentence('a:7000', { evidence: 'counter', hardBytes: 256 * MIB, peakBytes: 77 * MIB }),
    ).toContain('had reached 77 MiB (the counter counts every client class');
    expect(text.endsWith('before moving these slots again.')).toBe(true);
  });

  it('says "most likely" for the peak evidence only', () => {
    const peak = overrunSentence('a:7000', {
      evidence: 'peak',
      hardBytes: 256 * MIB,
      peakBytes: 200 * MIB,
    });
    expect(peak).toContain('reached 200 MiB of the 256 MiB');
    expect(peak).toContain('most likely passed it');
    const counter = overrunSentence('a:7000', {
      evidence: 'counter',
      hardBytes: null,
      peakBytes: null,
    });
    expect(counter).not.toContain('most likely');
  });
});
