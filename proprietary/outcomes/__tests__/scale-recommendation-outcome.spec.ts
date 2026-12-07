import { OUTCOME_SOURCE_CAP, type ScaleRecommendation } from '@betterdb/shared';
import { MemoryAdapter } from '@app/storage/adapters/memory.adapter';
import type { ConnectionRegistry } from '@app/connections/connection-registry.service';
import { scaleRecommendationOutcomeOf } from '../sources/scale-recommendation-outcome.mapper';
import { ScaleRecommendationOutcomeSource } from '../sources/scale-recommendation-outcome.source';

const HOUR = 60 * 60_000;

function record(over: Partial<ScaleRecommendation> = {}): ScaleRecommendation {
  return {
    id: 'rec-1',
    clusterId: 'seed',
    direction: 'out',
    status: 'acted_on',
    openedAt: 0,
    updatedAt: 10 * HOUR,
    lastRecommendedAt: 5 * HOUR,
    quietMs: 0,
    quietCountedAt: null,
    revision: 0,
    highestTarget: 5,
    highestShards: 3,
    closedAt: 5 * HOUR,
    currentShards: 3,
    targetShards: 5,
    uncappedTarget: 5,
    rules: ['cpu'],
    evidence: { cpu: { avg: 0.75 }, memory: { avg: 0.3 } } as never,
    targetHistory: [],
    snooze: null,
    actedOn: {
      at: 5 * HOUR,
      shardsBefore: 3,
      shardsAfter: 5,
      before: { cpuAvg: 0.75, memoryAvg: 0.3 },
      topology: 't',
      stableSince: 5 * HOUR,
      after: { cpuAvg: 0.44, memoryAvg: 0.18, from: 6 * HOUR, to: 8 * HOUR },
      verdict: 'improved',
      verdictAt: 8 * HOUR,
      detail: 'No rule fires.',
    },
    clearedReason: null,
    clearedBlockers: null,
    ...over,
  };
}

describe('scaleRecommendationOutcomeOf', () => {
  it('records the change as made outside BetterDB, with the CPU before, projected and measured', () => {
    expect(scaleRecommendationOutcomeOf(record())).toEqual({
      id: 'scale_recommendation:rec-1',
      source: 'scale_recommendation',
      sourceId: 'rec-1',
      connectionId: 'seed',
      kind: 'scale_out',
      title: 'Added 2 shards (3 to 5)',
      detail: 'Recommended by BetterDB and made outside it. No rule fires.',
      trigger: 'manual',
      actor: null,
      startedAt: 5 * HOUR,
      endedAt: 5 * HOUR,
      verifiedAt: 8 * HOUR,
      verdict: 'improved',
      metric: {
        label: 'Cluster CPU average',
        unit: 'rate',
        before: 0.75,
        projected: 0.45,
        measured: 0.44,
        lowerIsBetter: true,
      },
      revertedBySourceId: null,
      link: '/cluster?connection=seed',
    });
  });

  it('reads memory for a memory recommendation, and is pending before the after window', () => {
    const pending = record({
      rules: ['memory_forecast'],
      actedOn: {
        ...record().actedOn!,
        after: null,
        verdict: 'pending',
        verdictAt: null,
        detail: null,
      },
    });
    const outcome = scaleRecommendationOutcomeOf(pending);
    expect(outcome?.verdict).toBe('pending');
    expect(outcome?.metric).toMatchObject({ before: 0.3, measured: null });
    expect(outcome?.detail).toContain('being measured');
  });

  it('records a removed shard as scale in, with the load spread over one shard fewer', () => {
    const removed = record({
      direction: 'in',
      currentShards: 5,
      targetShards: 4,
      rules: ['cpu', 'memory'],
      actedOn: {
        ...record().actedOn!,
        shardsBefore: 5,
        shardsAfter: 4,
        before: { cpuAvg: 0.3, memoryAvg: 0.3 },
        after: { cpuAvg: 0.37, memoryAvg: 0.38, from: 6 * HOUR, to: 8 * HOUR },
        detail: 'The load stays under the scale-out lines.',
      },
    });
    expect(scaleRecommendationOutcomeOf(removed)).toMatchObject({
      kind: 'scale_in',
      title: 'Removed 1 shard (5 to 4)',
      verdict: 'improved',
      detail:
        'Recommended by BetterDB and made outside it. The load stays under the scale-out lines.',
      metric: { label: 'Cluster CPU average', before: 0.3, projected: 0.375, measured: 0.37 },
    });
  });

  it('has no outcome for a recommendation that was not acted on', () => {
    expect(scaleRecommendationOutcomeOf(record({ status: 'cleared', actedOn: null }))).toBeNull();
  });
});

describe('ScaleRecommendationOutcomeSource', () => {
  it('reads the acted-on recommendations of the seed, for a member too', async () => {
    const storage = new MemoryAdapter();
    await storage.initialize();
    await storage.createScaleRecommendation(record());
    await storage.createScaleRecommendation(
      record({ id: 'rec-2', actedOn: { ...record().actedOn!, at: 50 * HOUR } }),
    );
    await storage.createScaleRecommendation(
      record({ id: 'rec-3', status: 'cleared', actedOn: null }),
    );
    const registry = {
      getConfig: (id: string) => (id === 'member' ? { membership: { seedId: 'seed' } } : null),
    } as unknown as ConnectionRegistry;
    const source = new ScaleRecommendationOutcomeSource(storage, registry);
    const read = await source.read('member', 0, 10 * HOUR);
    expect(read.records.map((each) => each.sourceId)).toEqual(['rec-1']);
    expect(read.truncated).toBe(false);
    expect(source.storedUnder('member')).toBe('seed');
    expect(OUTCOME_SOURCE_CAP).toBeGreaterThan(1);
  });
});
