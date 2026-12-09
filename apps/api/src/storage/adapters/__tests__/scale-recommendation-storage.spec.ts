import type { ClusterNodeLoadSample, ScaleEvaluation, ScaleRecommendation } from '@betterdb/shared';
import { DEFAULT_SCALE_RECOMMENDATION_SETTINGS } from '@betterdb/shared';
import type { StoragePort } from '../../../common/interfaces/storage-port.interface';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client, Pool } from 'pg';
import { adapters } from './anomaly-storage-adapters';
import { PostgresAdapter } from '../postgres.adapter';
import { MemoryAdapter } from '../memory.adapter';
import { SqliteAdapter } from '../sqlite.adapter';
import { loadBetterSqlite3 } from '../better-sqlite3-driver';
import {
  LOAD_SAMPLE_WATERMARK_POSTGRES,
  LOAD_SAMPLE_WATERMARK_POSTGRES_SETUP,
  LOAD_SAMPLE_WATERMARK_SQLITE,
} from '../scale-recommendation-rows';

const sample = (over: Partial<ClusterNodeLoadSample> = {}): ClusterNodeLoadSample => ({
  clusterId: 'seed-a',
  nodeId: 'n1',
  shardId: 's1',
  address: '10.0.0.1:6379',
  timestamp: 60_000,
  primaryCount: 2,
  cpuBusy: 0.42,
  cpuSource: 'main_thread',
  usedMemory: 3_000_000_000,
  maxmemory: 4_000_000_000,
  maxmemoryPolicy: 'noeviction',
  evictedPerSec: null,
  opsPerSec: 1234.5,
  connectedClients: 17,
  ioThreadsActive: true,
  eventLoopBusy: 0.25,
  slotCpuUsecPerSec: null,
  pinnedSlotShare: null,
  slotCount: 8192,
  ...over,
});

const evaluation = (over: Partial<ScaleEvaluation> = {}): ScaleEvaluation => ({
  clusterId: 'seed-a',
  evaluatedAt: 1_000,
  state: 'ok',
  reason: null,
  readyInMs: null,
  coverage: 1,
  currentShards: 3,
  targetShards: null,
  uncappedTarget: null,
  rules: [],
  cpu: {
    ran: true,
    notRunReason: null,
    fired: false,
    viaMaxOnly: false,
    avg: 0.4,
    max: 0.5,
    overShare: 0,
    coveredMinutes: 120,
  },
  memory: {
    applies: false,
    leftOutReason: 'eviction_policy',
    fired: false,
    avg: null,
    max: null,
    overShare: null,
    coveredMinutes: 0,
    forecast: null,
  },
  keyLevel: null,
  rebalanceShardId: null,
  notes: [],
  projection: null,
  primaries: [],
  context: null,
  slotStats: 'unsupported',
  latestMinuteOver: false,
  latestMinuteMeasured: true,
  latestCompleteAt: 1_000,
  topology: 'n1:8192,n2:8192',
  scaleIn: null,
  ...over,
});

const recommendation = (over: Partial<ScaleRecommendation> = {}): ScaleRecommendation => ({
  id: 'rec-1',
  clusterId: 'seed-a',
  direction: 'out',
  status: 'open',
  openedAt: 1_000,
  updatedAt: 1_000,
  lastRecommendedAt: 1_000,
  quietMs: 0,
  quietCountedAt: null,
  revision: 0,
  highestTarget: 5,
  highestShards: 3,
  countSince: null,
  closedAt: null,
  currentShards: 3,
  targetShards: 5,
  uncappedTarget: 5,
  rules: ['cpu'],
  evidence: {
    cpu: evaluation().cpu,
    memory: evaluation().memory,
    notes: ['hot_key_unchecked'],
    projection: { cpuAvgAfter: 0.45, memoryAvgAfter: null, commandCpuPerShardAfter: null },
    primaries: [],
    context: { evictedPerSec: null, opsPerSec: 10, connectedClients: 3, eventLoopBusy: null },
    slotStats: 'unsupported',
    scaleIn: null,
  },
  targetHistory: [{ at: 1_000, from: null, to: 5 }],
  snooze: null,
  actedOn: null,
  clearedReason: null,
  clearedBlockers: null,
  ...over,
});

const scaleInRecord = (over: Partial<ScaleRecommendation> = {}): ScaleRecommendation =>
  recommendation({
    id: 'rec-in',
    direction: 'in',
    openedAt: 2_000,
    currentShards: 5,
    targetShards: 4,
    uncappedTarget: 4,
    highestTarget: 4,
    highestShards: 5,
    rules: ['cpu', 'memory'],
    ...over,
  });

// A transaction in another schema can hold the Postgres visibility horizon open.
async function waitForMarker(
  read: () => ReturnType<StoragePort['clusterNodeLoadWatermark']>,
  timestamp: number,
) {
  const deadline = Date.now() + 5_000;
  let result = await read();
  while (result.earliestTimestamp !== timestamp && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    result = await read();
  }
  return result;
}

describe.each(adapters)('%s scaling recommendation storage', (_name, make) => {
  let storage: StoragePort;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ storage, cleanup } = await make());
  });
  afterEach(async () => cleanup());

  it('stores samples and reads a range ascending, one row per node and tick', async () => {
    await storage.saveClusterNodeLoadSamples([
      sample({ timestamp: 120_000, nodeId: 'n2' }),
      sample({ timestamp: 120_000 }),
      sample(),
      sample({ clusterId: 'seed-b' }),
    ]);
    await storage.saveClusterNodeLoadSamples([sample()]);
    const rows = await storage.getClusterNodeLoadSamples({
      clusterId: 'seed-a',
      from: 0,
      to: 200_000,
    });
    expect(rows.map((row) => [row.timestamp, row.nodeId])).toEqual([
      [60_000, 'n1'],
      [120_000, 'n1'],
      [120_000, 'n2'],
    ]);
    expect(rows[0]).toEqual(sample());
    const newest = await storage.getClusterNodeLoadSamples({
      clusterId: 'seed-a',
      from: 0,
      to: 200_000,
      limit: 2,
    });
    expect(newest.map((row) => row.timestamp)).toEqual([120_000, 120_000]);
  });

  it('reports a sample committed into an older minute after the cursor moved', async () => {
    await storage.saveClusterNodeLoadSamples([sample({ timestamp: 180_000 })]);
    const range = { clusterId: 'seed-a', from: 0, to: 200_000 };
    const first = await waitForMarker(
      () => storage.clusterNodeLoadWatermark({ ...range, storedAfter: 0 }),
      180_000,
    );
    expect(first.earliestTimestamp).toBe(180_000);
    expect(first.latestStoredAt).toBeGreaterThan(0);
    const consumed = await storage.clusterNodeLoadWatermark({
      ...range,
      storedAfter: first.latestStoredAt,
    });
    expect(consumed.earliestTimestamp).toBeNull();
    await storage.saveClusterNodeLoadSamples([sample({ timestamp: 60_000, nodeId: 'n2' })]);
    const late = await waitForMarker(
      () => storage.clusterNodeLoadWatermark({ ...range, storedAfter: first.latestStoredAt }),
      60_000,
    );
    if (storage instanceof SqliteAdapter) {
      expect(late.latestStoredAt).toBe(first.latestStoredAt + 1);
    }
    expect(late.earliestTimestamp).toBe(60_000);
    expect(late.latestStoredAt).toBeGreaterThanOrEqual(first.latestStoredAt);
  });

  it('sums each tick for the memory forecast', async () => {
    await storage.saveClusterNodeLoadSamples([
      sample({ timestamp: 60_000, nodeId: 'n1', usedMemory: 10 }),
      sample({ timestamp: 60_000, nodeId: 'n2', usedMemory: 20 }),
      sample({ timestamp: 120_000, nodeId: 'n1', usedMemory: 15, maxmemory: 100 }),
    ]);
    expect(
      await storage.getClusterLoadTotals({ clusterId: 'seed-a', from: 0, to: 200_000 }),
    ).toEqual([
      { timestamp: 60_000, rows: 2, primaryCount: 2, usedMemory: 30, maxmemory: 8_000_000_000 },
      { timestamp: 120_000, rows: 1, primaryCount: 2, usedMemory: 15, maxmemory: 100 },
    ]);
  });

  it('prunes samples older than the cutoff, for one cluster or all', async () => {
    await storage.saveClusterNodeLoadSamples([
      sample({ timestamp: 1_000 }),
      sample({ timestamp: 9_000 }),
      sample({ clusterId: 'seed-b', timestamp: 1_000 }),
    ]);
    expect(await storage.pruneOldClusterNodeLoadSamples(5_000, 'seed-b')).toBe(1);
    expect(await storage.pruneOldClusterNodeLoadSamples(5_000)).toBe(1);
    expect(
      await storage.getClusterNodeLoadSamples({ clusterId: 'seed-a', from: 0, to: 10_000 }),
    ).toHaveLength(1);
    if (storage instanceof SqliteAdapter) {
      const handle = storage.getRawDatabaseHandle();
      if (handle.kind !== 'sqlite' && handle.kind !== 'libsql') {
        throw new Error('expected a sqlite handle');
      }
      const marks = handle.db
        .prepare('SELECT timestamp FROM cluster_node_load_commits ORDER BY timestamp')
        .all() as { timestamp: number }[];
      expect(marks.map((mark) => mark.timestamp)).toEqual([9_000]);
    }
  });

  it('keeps one evaluation per cluster', async () => {
    expect(await storage.getScaleEvaluation('seed-a')).toBeNull();
    await storage.saveScaleEvaluation(evaluation());
    await storage.saveScaleEvaluation(
      evaluation({ evaluatedAt: 2_000, state: 'collecting', readyInMs: 60_000 }),
    );
    expect(await storage.getScaleEvaluation('seed-a')).toEqual(
      evaluation({ evaluatedAt: 2_000, state: 'collecting', readyInMs: 60_000 }),
    );
  });

  it('upserts settings per cluster', async () => {
    expect(await storage.getScaleRecommendationSettings('seed-a')).toBeNull();
    const stored = {
      clusterId: 'seed-a',
      settings: {
        ...DEFAULT_SCALE_RECOMMENDATION_SETTINGS,
        windowMinutes: 240,
        forecastDays: null,
        scaleIn: true,
      },
      updatedAt: 5,
    };
    await storage.saveScaleRecommendationSettings({ ...stored, updatedAt: 1 });
    await storage.saveScaleRecommendationSettings(stored);
    expect(await storage.getScaleRecommendationSettings('seed-a')).toEqual(stored);
  });

  it('allows one open recommendation per cluster and direction, and updates in place', async () => {
    expect(await storage.createScaleRecommendation(recommendation())).toEqual(recommendation());
    expect(await storage.createScaleRecommendation(recommendation({ id: 'rec-2' }))).toBeNull();
    expect(
      await storage.createScaleRecommendation(recommendation({ id: 'rec-3', clusterId: 'seed-b' })),
    ).not.toBeNull();
    const snoozed = recommendation({
      targetShards: 6,
      targetHistory: [
        { at: 1_000, from: null, to: 5 },
        { at: 2_000, from: 5, to: 6 },
      ],
      snooze: { at: 2_000, until: 9_000, note: 'next sprint', target: 6, by: null },
      updatedAt: 2_000,
    });
    expect(await storage.updateScaleRecommendation(snoozed)).toBe(true);
    expect(await storage.getScaleRecommendation('rec-1')).toEqual({ ...snoozed, revision: 1 });
    await storage.updateScaleRecommendation({
      ...snoozed,
      revision: 1,
      status: 'cleared',
      closedAt: 3_000,
    });
    expect(
      await storage.createScaleRecommendation(recommendation({ id: 'rec-4', openedAt: 4_000 })),
    ).not.toBeNull();
  });

  it('keeps one open recommendation per direction, and lists by direction', async () => {
    const scaleIn = scaleInRecord();
    expect(await storage.createScaleRecommendation(scaleIn)).toEqual(scaleIn);
    expect(await storage.createScaleRecommendation(recommendation())).not.toBeNull();
    expect(
      await storage.createScaleRecommendation({ ...scaleIn, id: 'rec-in-2', openedAt: 3_000 }),
    ).toBeNull();
    expect(
      (await storage.listScaleRecommendations({ clusterId: 'seed-a' })).map((r) => r.id),
    ).toEqual(['rec-in', 'rec-1']);
    expect(
      await storage.listScaleRecommendations({ clusterId: 'seed-a', directions: ['in'] }),
    ).toEqual([scaleIn]);
    expect(
      (
        await storage.listScaleRecommendations({
          clusterId: 'seed-a',
          directions: ['out', 'in'],
          statuses: ['open'],
        })
      ).map((r) => r.id),
    ).toEqual(['rec-in', 'rec-1']);
  });

  it('keeps the reason a record was cleared for, and its causes', async () => {
    await storage.createScaleRecommendation(recommendation({ direction: 'in' }));
    const read = (await storage.getScaleRecommendation('rec-1')) as ScaleRecommendation;
    expect(read).toMatchObject({ clearedReason: null, clearedBlockers: null });
    await storage.updateScaleRecommendation({
      ...read,
      status: 'cleared',
      closedAt: 2_000,
      clearedReason: 'conditions_changed',
      clearedBlockers: ['load', 'memory_fit'],
    });
    const [latest] = await storage.listScaleRecommendations({
      clusterId: 'seed-a',
      directions: ['in'],
      limit: 1,
    });
    expect(latest).toMatchObject({
      status: 'cleared',
      clearedReason: 'conditions_changed',
      clearedBlockers: ['load', 'memory_fit'],
    });
  });

  it('writes a record only at the revision it was read, and says when it did not', async () => {
    await storage.createScaleRecommendation(recommendation());
    const read = (await storage.getScaleRecommendation('rec-1')) as ScaleRecommendation;
    const snooze = { at: 2_000, until: 9_000, note: null, target: 5, by: null };
    expect(await storage.updateScaleRecommendation({ ...read, snooze })).toBe(true);
    // A second writer that read the same revision loses: its acted-on mark is not written.
    expect(
      await storage.updateScaleRecommendation({ ...read, status: 'acted_on', closedAt: 3_000 }),
    ).toBe(false);
    const stored = await storage.getScaleRecommendation('rec-1');
    expect(stored).toMatchObject({ status: 'open', snooze, revision: 1 });
    expect(await storage.updateScaleRecommendation({ ...read, id: 'missing' })).toBe(false);
    expect(
      await storage.updateScaleRecommendation({
        ...(stored as ScaleRecommendation),
        quietMs: 60_000,
      }),
    ).toBe(true);
    expect(await storage.getScaleRecommendation('rec-1')).toMatchObject({
      quietMs: 60_000,
      quietCountedAt: null,
      revision: 2,
    });
  });

  it('lists newest first, by status and by when it was acted on', async () => {
    const actedOn = {
      at: 5_000,
      shardsBefore: 3,
      shardsAfter: 5,
      before: { cpuAvg: 0.75, memoryAvg: null },
      topology: 't',
      stableSince: 5_000,
      after: null,
      verdict: 'improved' as const,
      verdictAt: 7_000,
      detail: 'No rule fires.',
    };
    await storage.createScaleRecommendation(
      recommendation({ id: 'old', status: 'acted_on', closedAt: 5_000, actedOn }),
    );
    await storage.createScaleRecommendation(recommendation({ id: 'new', openedAt: 6_000 }));
    expect(
      (await storage.listScaleRecommendations({ clusterId: 'seed-a' })).map((r) => r.id),
    ).toEqual(['new', 'old']);
    const acted = await storage.listScaleRecommendations({
      clusterId: 'seed-a',
      statuses: ['acted_on'],
      actedOnFrom: 4_000,
      actedOnTo: 6_000,
    });
    expect(acted.map((r) => r.id)).toEqual(['old']);
    expect(acted[0].actedOn).toEqual(actedOn);
    expect(
      await storage.listScaleRecommendations({ clusterId: 'seed-a', actedOnFrom: 5_001 }),
    ).toEqual([]);
  });

  it('prunes closed recommendations older than the cutoff, and keeps open ones and ones still being judged', async () => {
    await storage.createScaleRecommendation(recommendation({ id: 'open' }));
    await storage.createScaleRecommendation(
      recommendation({ id: 'gone', status: 'cleared', closedAt: 1_000 }),
    );
    await storage.createScaleRecommendation(
      recommendation({ id: 'kept', status: 'cleared', closedAt: 9_000 }),
    );
    const actedOn = (verdict: 'pending' | 'improved') => ({
      at: 1_000,
      shardsBefore: 3,
      shardsAfter: 5,
      before: { cpuAvg: 0.75, memoryAvg: null },
      topology: 't',
      stableSince: 1_000,
      after: null,
      verdict,
      verdictAt: null,
      detail: null,
    });
    await storage.createScaleRecommendation(
      recommendation({
        id: 'judging',
        clusterId: 'seed-b',
        status: 'acted_on',
        closedAt: 1_000,
        actedOn: actedOn('pending'),
      }),
    );
    await storage.createScaleRecommendation(
      recommendation({
        id: 'judged',
        status: 'acted_on',
        closedAt: 1_000,
        actedOn: actedOn('improved'),
      }),
    );
    expect(await storage.pruneOldScaleRecommendations(5_000)).toBe(2);
    expect(
      (await storage.listScaleRecommendations({ clusterId: 'seed-a' })).map((r) => r.id).sort(),
    ).toEqual(['kept', 'open']);
    expect(
      (await storage.listScaleRecommendations({ clusterId: 'seed-b' })).map((r) => r.id),
    ).toEqual(['judging']);
  });

  it('allows one record per cluster that is open or still being judged', async () => {
    const pending = {
      at: 1_000,
      shardsBefore: 3,
      shardsAfter: 5,
      before: { cpuAvg: 0.75, memoryAvg: null },
      topology: 't',
      stableSince: 1_000,
      after: null,
      verdict: 'pending' as const,
      verdictAt: null,
      detail: null,
    };
    expect(
      await storage.createScaleRecommendation(
        recommendation({ id: 'judging', status: 'acted_on', closedAt: 1_000, actedOn: pending }),
      ),
    ).not.toBeNull();
    expect(await storage.createScaleRecommendation(recommendation({ id: 'open' }))).toBeNull();
    expect(
      await storage.createScaleRecommendation(recommendation({ id: 'other', clusterId: 'seed-b' })),
    ).not.toBeNull();
    const [judging] = await storage.listScaleRecommendations({ clusterId: 'seed-a' });
    await storage.updateScaleRecommendation({
      ...judging,
      actedOn: { ...pending, verdict: 'improved', verdictAt: 2_000 },
    });
    expect(await storage.createScaleRecommendation(recommendation({ id: 'open' }))).not.toBeNull();
  });

  it('refuses a scale-in record while a scale-out record is open or still being judged', async () => {
    expect(await storage.createScaleRecommendation(recommendation())).not.toBeNull();
    expect(await storage.createScaleRecommendation(scaleInRecord())).toBeNull();
    const pending = {
      at: 2_000,
      shardsBefore: 3,
      shardsAfter: 5,
      before: { cpuAvg: 0.4, memoryAvg: null },
      topology: 't',
      stableSince: 2_000,
      after: null,
      verdict: 'pending' as const,
      verdictAt: null,
      detail: null,
    };
    expect(
      await storage.createScaleRecommendation(
        recommendation({
          id: 'rec-pending',
          clusterId: 'seed-c',
          status: 'acted_on',
          closedAt: 2_000,
          actedOn: pending,
        }),
      ),
    ).not.toBeNull();
    expect(
      await storage.createScaleRecommendation(
        scaleInRecord({ id: 'rec-in-c', clusterId: 'seed-c' }),
      ),
    ).toBeNull();
  });

  it('writes a scale-out create and a scale-in clear together, or neither', async () => {
    const scaleIn = scaleInRecord();
    await storage.createScaleRecommendation(scaleIn);
    const applied = await storage.applyScaleRecommendationWrites({
      creates: [recommendation({ id: 'rec-out', updatedAt: 4_000 })],
      updates: [
        {
          ...scaleIn,
          status: 'cleared',
          closedAt: 4_000,
          updatedAt: 4_000,
          clearedReason: 'scale_out',
        },
      ],
    });
    expect(applied).toEqual({ applied: true, cleared: [] });
    expect(await storage.getScaleRecommendation('rec-in')).toMatchObject({
      status: 'cleared',
      revision: 1,
    });
    expect(await storage.getScaleRecommendation('rec-out')).toMatchObject({ status: 'open' });

    await storage.createScaleRecommendation(
      scaleInRecord({ id: 'rec-in-b', clusterId: 'seed-b' }),
    );
    const rolled = await storage.applyScaleRecommendationWrites({
      creates: [recommendation({ id: 'rec-out-b', clusterId: 'seed-b' })],
      updates: [
        scaleInRecord({
          id: 'rec-in-b',
          clusterId: 'seed-b',
          revision: 5,
          status: 'cleared',
          closedAt: 5_000,
        }),
      ],
    });
    expect(rolled).toEqual({ applied: false, cleared: [] });
    expect(await storage.getScaleRecommendation('rec-out-b')).toBeNull();
    expect(await storage.getScaleRecommendation('rec-in-b')).toMatchObject({
      status: 'open',
      revision: 0,
    });
  });

  it('rejects a batch that reuses a cleared recommendation id', async () => {
    const cleared = recommendation({ status: 'cleared', closedAt: 2_000 });
    await storage.createScaleRecommendation(cleared);

    expect(await storage.applyScaleRecommendationWrites({
      creates: [recommendation({ id: 'other', clusterId: 'seed-b' }), recommendation()],
      updates: [],
    })).toEqual({ applied: false, cleared: [] });
    expect(await storage.getScaleRecommendation('other')).toBeNull();
    expect(await storage.getScaleRecommendation(cleared.id)).toEqual(cleared);
  });

  it('rejects a disabled clear after scale in is re-enabled', async () => {
    const open = scaleInRecord();
    await storage.createScaleRecommendation(open);
    await storage.saveScaleRecommendationSettings({
      clusterId: open.clusterId,
      settings: { ...DEFAULT_SCALE_RECOMMENDATION_SETTINGS, scaleIn: true },
      updatedAt: 3_000,
    });
    const answer = await storage.applyScaleRecommendationWrites({
      creates: [],
      updates: [{ ...open, status: 'cleared', clearedReason: 'disabled', closedAt: 4_000 }],
      expectedSettings: { clusterId: open.clusterId, enabled: true, scaleIn: false },
    });

    expect(answer).toEqual({ applied: false, cleared: [] });
    expect(await storage.getScaleRecommendation(open.id)).toEqual(open);
  });

  it('clears an open scale-in record when a scale-out record is opened beside it', async () => {
    await storage.createScaleRecommendation(scaleInRecord({ updatedAt: 2_000 }));
    const applied = await storage.applyScaleRecommendationWrites({
      creates: [recommendation({ id: 'rec-out', updatedAt: 5_000 })],
      updates: [],
    });
    expect(applied.applied).toBe(true);
    expect(applied.cleared).toEqual([
      expect.objectContaining({
        id: 'rec-in',
        status: 'cleared',
        clearedReason: 'scale_out',
        revision: 1,
      }),
    ]);
    expect(await storage.getScaleRecommendation('rec-in')).toMatchObject({
      status: 'cleared',
      clearedReason: 'scale_out',
      closedAt: 5_000,
      revision: 1,
    });
    expect(await storage.getScaleRecommendation('rec-out')).toMatchObject({ status: 'open' });
  });

  it('does not clear a scale-in record that changed after the scale-out was evaluated', async () => {
    await storage.createScaleRecommendation(scaleInRecord({ updatedAt: 6_000 }));
    const applied = await storage.applyScaleRecommendationWrites({
      creates: [recommendation({ id: 'rec-out', updatedAt: 5_000 })],
      updates: [],
    });
    expect(applied).toEqual({ applied: false, cleared: [] });
    expect(await storage.getScaleRecommendation('rec-out')).toBeNull();
    expect(await storage.getScaleRecommendation('rec-in')).toMatchObject({
      status: 'open',
      revision: 0,
    });
  });

  it('clears a scale-in record the same batch left open when the scale-out is as new', async () => {
    const scaleIn = scaleInRecord({ updatedAt: 2_000 });
    await storage.createScaleRecommendation(scaleIn);
    const applied = await storage.applyScaleRecommendationWrites({
      creates: [recommendation({ id: 'rec-out', updatedAt: 5_000 })],
      updates: [
        {
          ...scaleIn,
          snooze: { at: 5_000, until: 5_000 + 7 * 86_400_000, note: null, target: 4, by: null },
          updatedAt: 5_000,
        },
      ],
    });
    expect(applied.applied).toBe(true);
    expect(await storage.getScaleRecommendation('rec-in')).toMatchObject({
      status: 'cleared',
      clearedReason: 'scale_out',
      closedAt: 5_000,
    });
    expect(await storage.getScaleRecommendation('rec-out')).toMatchObject({ status: 'open' });
  });

  it('refuses a scale-in create during the cooldown after a safety clear', async () => {
    const closedAt = 10_000;
    const day = 24 * 60 * 60_000;
    await storage.createScaleRecommendation(
      scaleInRecord({
        status: 'cleared',
        openedAt: 1_000,
        updatedAt: closedAt,
        closedAt,
        clearedReason: 'conditions_changed',
        clearedBlockers: ['memory_fit'],
      }),
    );
    const tooSoon = scaleInRecord({
      id: 'rec-in-2',
      status: 'open',
      openedAt: closedAt + day - 1,
      updatedAt: closedAt + day - 1,
      closedAt: null,
      clearedReason: null,
      clearedBlockers: null,
    });
    expect(
      await storage.applyScaleRecommendationWrites({ creates: [tooSoon], updates: [] }),
    ).toEqual({ applied: false, cleared: [] });
    expect(await storage.getScaleRecommendation('rec-in-2')).toBeNull();
    const ready = scaleInRecord({
      id: 'rec-in-3',
      status: 'open',
      openedAt: closedAt + day,
      updatedAt: closedAt + day,
      closedAt: null,
      clearedReason: null,
      clearedBlockers: null,
    });
    expect(
      (await storage.applyScaleRecommendationWrites({ creates: [ready], updates: [] })).applied,
    ).toBe(true);
    expect(await storage.getScaleRecommendation('rec-in-3')).toMatchObject({ status: 'open' });
  });

  it('keeps a used memory of zero and leaves a tick with an unread one out of the forecast', async () => {
    await storage.saveClusterNodeLoadSamples([
      sample({ timestamp: 60_000, nodeId: 'n1', usedMemory: null }),
      sample({ timestamp: 60_000, nodeId: 'n2', usedMemory: 20 }),
      sample({ timestamp: 120_000, nodeId: 'n1', usedMemory: 0 }),
      sample({ timestamp: 120_000, nodeId: 'n2', usedMemory: 15 }),
    ]);
    const rows = await storage.getClusterNodeLoadSamples({
      clusterId: 'seed-a',
      from: 0,
      to: 200_000,
    });
    expect(rows.map((row) => [row.timestamp, row.nodeId, row.usedMemory])).toEqual([
      [60_000, 'n1', null],
      [60_000, 'n2', 20],
      [120_000, 'n1', 0],
      [120_000, 'n2', 15],
    ]);
    expect(
      await storage.getClusterLoadTotals({ clusterId: 'seed-a', from: 0, to: 200_000 }),
    ).toEqual([
      { timestamp: 120_000, rows: 2, primaryCount: 2, usedMemory: 15, maxmemory: 8_000_000_000 },
    ]);
  });
});

describe('SqliteAdapter load-sample watermark', () => {
  it('reads the cursor from the commit marker index', async () => {
    const storage = new SqliteAdapter({ filepath: ':memory:' });
    await storage.initialize();
    try {
      const handle = storage.getRawDatabaseHandle();
      if (handle.kind !== 'sqlite' && handle.kind !== 'libsql') {
        throw new Error('expected a sqlite handle');
      }
      const plan = handle.db.prepare(`EXPLAIN QUERY PLAN ${LOAD_SAMPLE_WATERMARK_SQLITE}`).all(
        'seed-a',
        0,
        0,
        1,
      ) as { detail: string }[];
      expect(plan.map((row) => row.detail).join('\n')).toContain(
        'idx_cluster_node_load_commits_cursor',
      );
    } finally {
      await storage.close();
    }
  });
});

describe('SqliteAdapter scaling recommendation upgrade', () => {
  it('replaces the open-only index of an earlier development schema', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scale-upgrade-'));
    const filepath = path.join(dir, 'db.sqlite');
    try {
      const Database = await loadBetterSqlite3();
      const raw = new Database(filepath);
      raw.exec(`
        CREATE TABLE scale_recommendations (
          id TEXT PRIMARY KEY, cluster_id TEXT NOT NULL, direction TEXT NOT NULL,
          status TEXT NOT NULL, opened_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
          last_recommended_at BIGINT NOT NULL, closed_at BIGINT, acted_on_at BIGINT,
          current_shards INTEGER NOT NULL, target_shards INTEGER NOT NULL,
          uncapped_target INTEGER NOT NULL, rules TEXT NOT NULL, evidence TEXT NOT NULL,
          target_history TEXT NOT NULL, snooze TEXT, acted_on TEXT,
          highest_shards INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX idx_scale_recommendations_open
          ON scale_recommendations(cluster_id, direction) WHERE status = 'open';
      `);
      raw.close();
      const storage = new SqliteAdapter({ filepath });
      await storage.initialize();
      const check = new Database(filepath);
      const indexes = (
        check
          .prepare(
            "SELECT name FROM sqlite_master WHERE tbl_name = 'scale_recommendations' AND type = 'index'",
          )
          .all() as { name: string }[]
      ).map((row) => row.name);
      const columns = (
        check.prepare('PRAGMA table_info(scale_recommendations)').all() as { name: string }[]
      ).map((row) => row.name);
      check.close();
      expect(indexes).toContain('idx_scale_recommendations_active');
      expect(indexes).not.toContain('idx_scale_recommendations_open');
      // highest_shards shipped with scale out and has no upgrade. cleared_reason and
      // cleared_blockers are added for a database created before scale in.
      expect(columns).toEqual(
        expect.arrayContaining([
          'quiet_ms',
          'quiet_counted_at',
          'revision',
          'highest_target',
          'pending_verdict',
          'highest_shards',
          'cleared_reason',
          'cleared_blockers',
          'count_since',
        ]),
      );
      expect(await storage.createScaleRecommendation(recommendation())).not.toBeNull();
      await storage.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads a used memory of zero from before the known flag as unread', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scale-used-memory-'));
    const filepath = path.join(dir, 'db.sqlite');
    try {
      const storage = new SqliteAdapter({ filepath });
      await storage.initialize();
      const handle = storage.getRawDatabaseHandle();
      if (handle.kind !== 'sqlite' && handle.kind !== 'libsql') {
        throw new Error('expected a sqlite handle');
      }
      handle.db
        .prepare(
          `INSERT INTO cluster_node_load_samples (
             cluster_id, node_id, shard_id, address, timestamp, primary_count,
             cpu_busy, cpu_source, used_memory, maxmemory, maxmemory_policy,
             ops_per_sec, connected_clients, io_threads_active, slot_count
           ) VALUES
             ('seed-a', 'old-zero', 's1', '10.0.0.1:6379', 60000, 2, 0.1, 'main_thread', 0, 1000, 'noeviction', 1, 1, 0, 8192),
             ('seed-a', 'old-used', 's1', '10.0.0.2:6379', 60000, 2, 0.1, 'main_thread', 40, 1000, 'noeviction', 1, 1, 0, 8192)`,
        )
        .run();
      const rows = await storage.getClusterNodeLoadSamples({
        clusterId: 'seed-a',
        from: 0,
        to: 200_000,
      });
      expect(rows.map((row) => [row.nodeId, row.usedMemory])).toEqual([
        ['old-used', 40],
        ['old-zero', null],
      ]);
      expect(
        await storage.getClusterLoadTotals({ clusterId: 'seed-a', from: 0, to: 200_000 }),
      ).toEqual([]);
      await storage.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

const postgresEnabled = adapters.some(([name]) => name === 'PostgresAdapter');

(postgresEnabled ? describe : describe.skip)('PostgresAdapter load-sample watermark', () => {
  const dsn =
    process.env.ANOMALY_STORAGE_POSTGRES_TEST_DSN ??
    'postgres://betterdb:devpassword@localhost:5433/betterdb';

  it('reports a late legacy row to two readers that had consumed the same horizon', async () => {
    const schema = `scale_wm_${randomUUID().replace(/-/g, '')}`;
    const storage = new PostgresAdapter({ connectionString: dsn, schema });
    const other = new PostgresAdapter({ connectionString: dsn, schema });
    const pool = new Pool({ connectionString: dsn });
    const query = { clusterId: 'seed-a', from: 0, to: 200_000, storedAfter: 0 };
    try {
      await storage.initialize();
      await other.initialize();
      const baseline = await other.clusterNodeLoadWatermark(query);
      await pool.query(
        `INSERT INTO "${schema}".cluster_node_load_samples (
           cluster_id, node_id, shard_id, address, timestamp, primary_count,
           cpu_source, used_memory, maxmemory, maxmemory_policy,
           ops_per_sec, connected_clients, io_threads_active, slot_count
         ) VALUES (
           'seed-a', 'legacy', 's1', '10.0.0.9:6379', 60000, 1,
           'main_thread', 10, 100, 'noeviction', 1, 1, 0, 8192
         )`,
      );
      const next = { ...query, storedAfter: baseline.latestStoredAt };
      expect((await storage.clusterNodeLoadWatermark(next)).earliestTimestamp).toBe(60_000);
      const reported = await waitForMarker(() => other.clusterNodeLoadWatermark(next), 60_000);
      expect(reported.earliestTimestamp).toBe(60_000);
      expect((await other.clusterNodeLoadWatermark({
        ...next, storedAfter: reported.latestStoredAt,
      })).earliestTimestamp).toBeNull();
    } finally {
      await storage.close().catch(() => undefined);
      await other.close().catch(() => undefined);
      try {
        await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await pool.end();
      }
    }
  }, 60_000);

  it('returns the horizon when nothing has been stored', async () => {
    const schema = `scale_wm_${randomUUID().replace(/-/g, '')}`;
    const storage = new PostgresAdapter({ connectionString: dsn, schema });
    const pool = new Pool({ connectionString: dsn });
    try {
      await storage.initialize();
      const watermark = await storage.clusterNodeLoadWatermark({
        clusterId: 'seed-a',
        from: 0,
        to: 200_000,
        storedAfter: 0,
      });
      expect(watermark.latestStoredAt).toBeGreaterThan(0);
      expect(watermark.earliestTimestamp).toBeNull();
    } finally {
      await storage.close().catch(() => undefined);
      try {
        await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await pool.end();
      }
    }
  }, 60_000);

  it('reads the cursor from the commit marker index', async () => {
    const schema = `scale_wm_${randomUUID().replace(/-/g, '')}`;
    const storage = new PostgresAdapter({ connectionString: dsn, schema });
    const client = new Client({ connectionString: dsn });
    const pool = new Pool({ connectionString: dsn });
    try {
      await storage.initialize();
      await client.connect();
      await client.query(`SET search_path TO ${schema}, public`);
      await client.query('BEGIN');
      await client.query(LOAD_SAMPLE_WATERMARK_POSTGRES_SETUP);
      const explained = await client.query(
        `EXPLAIN (COSTS OFF) ${LOAD_SAMPLE_WATERMARK_POSTGRES}`,
        ['seed-a', 0, 200_000, 1],
      );
      await client.query('ROLLBACK');
      const plan = explained.rows.map((row) => String(row['QUERY PLAN'])).join('\n');
      expect(plan).toContain('idx_cluster_node_load_commits_cursor');
      expect(plan).toContain('idx_cluster_node_load_samples_unstamped');
      expect(plan).not.toMatch(/Seq Scan/);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end().catch(() => undefined);
      await storage.close().catch(() => undefined);
      try {
        await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await pool.end();
      }
    }
  }, 60_000);
});

(postgresEnabled ? describe : describe.skip)('PostgresAdapter load-sample commit order', () => {
  const dsn =
    process.env.ANOMALY_STORAGE_POSTGRES_TEST_DSN ??
    'postgres://betterdb:devpassword@localhost:5433/betterdb';

  it('includes a row that commits after a newer one, though its transaction started first', async () => {
    const schema = `scale_wm_${randomUUID().replace(/-/g, '')}`;
    const storage = new PostgresAdapter({ connectionString: dsn, schema });
    const held = new Client({ connectionString: dsn });
    const pool = new Pool({ connectionString: dsn });
    try {
      await storage.initialize();
      await held.connect();
      await held.query(`SET search_path TO ${schema}, public`);
      await held.query('BEGIN');
      const inserted = await held.query(
        `WITH inserted AS (
           INSERT INTO cluster_node_load_samples (
             cluster_id, node_id, shard_id, address, timestamp, primary_count,
             cpu_source, used_memory, maxmemory, maxmemory_policy,
             ops_per_sec, connected_clients, io_threads_active, slot_count, commit_xid
           ) VALUES (
             'seed-a', 'late', 's1', '10.0.0.9:6379', 60000, 1,
             'main_thread', 10, 100, 'noeviction', 1, 1, 0, 8192, (pg_current_xact_id()::text)::bigint
           ) RETURNING cluster_id, timestamp, commit_xid
         )
         INSERT INTO cluster_node_load_commits (cluster_id, commit_key, timestamp)
         SELECT cluster_id, commit_xid, timestamp FROM inserted
         RETURNING commit_key`,
      );
      const heldXid = Number(inserted.rows[0].commit_key);
      await storage.saveClusterNodeLoadSamples([sample({ timestamp: 180_000, nodeId: 'newer' })]);
      const during = await storage.clusterNodeLoadWatermark({
        clusterId: 'seed-a',
        from: 0,
        to: 200_000,
        storedAfter: 0,
      });
      // The open transaction is still in progress, so the cursor cannot pass it.
      expect(during.latestStoredAt).toBeLessThanOrEqual(heldXid);
      expect(during.earliestTimestamp).not.toBe(60_000);
      await held.query('COMMIT');
      const after = await waitForMarker(
        () => storage.clusterNodeLoadWatermark({
          clusterId: 'seed-a',
          from: 0,
          to: 200_000,
          storedAfter: during.latestStoredAt,
        }),
        60_000,
      );
      expect(after.earliestTimestamp).toBe(60_000);
    } finally {
      await held.query('ROLLBACK').catch(() => undefined);
      await held.end().catch(() => undefined);
      await storage.close().catch(() => undefined);
      try {
        await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await pool.end();
      }
    }
  }, 60_000);
});

describe('MemoryAdapter load-sample watermark', () => {
  const range = { clusterId: 'seed-a', from: 0, to: 200_000 };

  it('finds the latest row in range past newer rows, and new rows from the mark', async () => {
    const storage = new MemoryAdapter();
    await storage.initialize();
    await storage.saveClusterNodeLoadSamples([sample({ timestamp: 120_000 })]);
    const first = await storage.clusterNodeLoadWatermark({ ...range, storedAfter: 0 });
    // Rows of the hour in progress are newer, but outside the range.
    await storage.saveClusterNodeLoadSamples([
      sample({ timestamp: 300_000 }),
      sample({ timestamp: 360_000 }),
    ]);
    expect(await storage.clusterNodeLoadWatermark({ ...range, storedAfter: 0 })).toEqual({
      latestStoredAt: first.latestStoredAt,
      earliestTimestamp: 120_000,
    });
    expect(
      await storage.clusterNodeLoadWatermark({ ...range, storedAfter: first.latestStoredAt }),
    ).toEqual({ latestStoredAt: first.latestStoredAt, earliestTimestamp: null });
    // A late row into an old minute, after the newer ones, is found from the mark.
    await storage.saveClusterNodeLoadSamples([sample({ timestamp: 60_000, nodeId: 'n2' })]);
    const late = await storage.clusterNodeLoadWatermark({
      ...range,
      storedAfter: first.latestStoredAt,
    });
    expect(late.earliestTimestamp).toBe(60_000);
    expect(late.latestStoredAt).toBeGreaterThan(first.latestStoredAt);
  });

  it('forgets the rows it prunes', async () => {
    const storage = new MemoryAdapter();
    await storage.initialize();
    await storage.saveClusterNodeLoadSamples([
      sample({ timestamp: 60_000 }),
      sample({ timestamp: 300_000 }),
    ]);
    await storage.pruneOldClusterNodeLoadSamples(200_000);
    expect(await storage.clusterNodeLoadWatermark({ ...range, storedAfter: 0 })).toEqual({
      latestStoredAt: 0,
      earliestTimestamp: null,
    });
  });
});
