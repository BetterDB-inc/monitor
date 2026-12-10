/**
 * entryAnalytics() — server-side count queries must not sample via SORTBY LIMIT.
 */
import { describe, it, expect, vi } from 'vitest';
import { Cluster } from 'iovalkey';
import { SemanticCache } from '../SemanticCache';
import { clusterScan } from '../cluster';
import type { Valkey } from '../types';

const TOTAL_ENTRIES = 15_000;
const NEVER_HIT_COUNT = 12_000;
const COLD_ENTRY_COUNT = 13_000;
// Valkey Search rejects a bare `*` query, so "every entry" is a range on inserted_at.
const ALL_ENTRIES = '@inserted_at:[-inf +inf]';
const HIT_AT_LEAST_ONCE = '@hit_count:[1 +inf]';

function makeAnalyticsMockClient() {
  const ftInfo = [
    'attributes',
    [
      ['identifier', 'embedding', 'type', 'VECTOR', 'index', ['dimensions', '2']],
      ['identifier', 'hit_count', 'type', 'NUMERIC'],
      ['identifier', 'last_accessed_at', 'type', 'NUMERIC'],
    ],
  ];

  const call = vi.fn(async (...args: unknown[]) => {
    const cmd = args[0] as string;
    if (cmd === 'FT.INFO') return ftInfo;
    if (cmd === 'FT.CREATE') return 'OK';
    if (cmd === 'FT.DROPINDEX') return 'OK';
    if (cmd === 'FT.SEARCH') {
      const filter = String(args[2] ?? '*');
      const limitIdx = args.indexOf('LIMIT');
      const limitCount = limitIdx >= 0 ? Number(args[limitIdx + 2]) : Number.POSITIVE_INFINITY;
      const isCountOnly = limitCount === 0;

      if (isCountOnly) {
        // Counts are complements: the code asks for the positive sets
        // (hit-at-least-once, warm) and derives never-hit / cold as
        // `total − matched`, so a hash missing the field counts as never-hit/cold.
        if (filter === ALL_ENTRIES) return [String(TOTAL_ENTRIES)];
        if (filter === '@hit_count:[1 +inf]') return [String(TOTAL_ENTRIES - NEVER_HIT_COUNT)];
        if (filter.includes('@last_accessed_at:'))
          return [String(TOTAL_ENTRIES - COLD_ENTRY_COUNT)];
        return ['0'];
      }

      // Top-N materialization — only hot entries (would hide never-hit in a 10k sample)
      return [
        '2',
        'cache:entry:hot-1',
        [
          'hit_count',
          '500',
          'last_accessed_at',
          '1',
          'inserted_at',
          '1',
          'category',
          '',
          'model',
          '',
        ],
        'cache:entry:hot-2',
        [
          'hit_count',
          '400',
          'last_accessed_at',
          '2',
          'inserted_at',
          '2',
          'category',
          '',
          'model',
          '',
        ],
      ];
    }
    return null;
  });

  return {
    call,
    hset: vi.fn(async () => 1),
    hget: vi.fn(async () => null),
    hgetall: vi.fn(async () => ({})),
    hincrby: vi.fn(async () => 0),
    expire: vi.fn(async () => 1),
    del: vi.fn(async () => 1),
    scan: vi.fn(async () => ['0', []]),
    get: vi.fn(async () => null),
    getBuffer: vi.fn(async () => null),
    set: vi.fn(async () => 'OK'),
    pipeline: vi.fn(() => ({
      hincrby: vi.fn().mockReturnThis(),
      hset: vi.fn().mockReturnThis(),
      exec: vi.fn(async () => [
        [null, 1],
        [null, 1],
      ]),
      call: vi.fn().mockReturnThis(),
      zadd: vi.fn().mockReturnThis(),
      zremrangebyscore: vi.fn().mockReturnThis(),
      zremrangebyrank: vi.fn().mockReturnThis(),
    })),
    zadd: vi.fn(async () => 1),
    zrange: vi.fn(async () => []),
    nodes: vi.fn(() => null),
  };
}

describe('entryAnalytics', () => {
  it('uses FT.SEARCH LIMIT 0 0 for counts so never-hit is correct when total > 10k', async () => {
    const client = makeAnalyticsMockClient();
    const cache = new SemanticCache({
      client: client as unknown as Valkey,
      embedFn: vi.fn(async () => [0.5, 0.5]),
      name: 'test_entry_analytics',
      embeddingCache: { enabled: false },
      discovery: { enabled: false },
      configRefresh: { enabled: false },
    });
    await cache.initialize();

    const result = await cache.entryAnalytics({ topN: 2, coldAfterDays: 7 });

    expect(result.totalEntries).toBe(TOTAL_ENTRIES);
    expect(result.neverHitCount).toBe(NEVER_HIT_COUNT);
    expect(result.coldEntryCount).toBe(COLD_ENTRY_COUNT);
    expect(result.hitAtLeastOnceCount).toBe(TOTAL_ENTRIES - NEVER_HIT_COUNT);
    expect(result.topEntries).toHaveLength(2);
    expect(result.topEntries[0].hitCount).toBe(500);

    const countCalls = client.call.mock.calls.filter(
      (c) => c[0] === 'FT.SEARCH' && c[c.indexOf('LIMIT') + 2] === '0',
    );
    expect(countCalls.length).toBeGreaterThanOrEqual(3);
    expect(countCalls.some((c) => c[2] === ALL_ENTRIES)).toBe(true);
    expect(countCalls.some((c) => c[2] === HIT_AT_LEAST_ONCE)).toBe(true);
    // Asserted here, not inside the mock: a failed expect() in the mock would
    // only surface as a rejected FT.SEARCH, which entryAnalytics() swallows.
    // Warm requires a recorded hit, so a never-hit entry (last_accessed_at 0)
    // stays cold even when the cutoff falls before the Unix epoch.
    const coldCall = countCalls.find((c) => String(c[2]).includes('@last_accessed_at:'));
    expect(coldCall).toBeDefined();
    expect(coldCall![2]).toMatch(/^@hit_count:\[1 \+inf\] @last_accessed_at:\[-?\d+ \+inf\]$/);

    const topCalls = client.call.mock.calls.filter(
      (c) => c[0] === 'FT.SEARCH' && c.includes('SORTBY'),
    );
    expect(topCalls).toHaveLength(1);
    // Only entries hit at least once can be "hottest".
    expect(topCalls[0][2]).toBe(HIT_AT_LEAST_ONCE);
    expect(topCalls[0]).toContain('LIMIT');
    expect(topCalls[0][topCalls[0].indexOf('LIMIT') + 2]).toBe('2');
    expect(result.sampled).toBe(false);
  });

  it('keeps never-hit entries cold when the cutoff falls before the Unix epoch', async () => {
    const client = makeAnalyticsMockClient();
    const cache = new SemanticCache({
      client: client as unknown as Valkey,
      embedFn: vi.fn(async () => [0.5, 0.5]),
      name: 'test_entry_analytics_epoch',
      embeddingCache: { enabled: false },
      discovery: { enabled: false },
      configRefresh: { enabled: false },
    });
    await cache.initialize();

    // ~82 years back: the cutoff is negative, so `@last_accessed_at:[cutoff +inf]`
    // alone would also match never-hit entries stored with last_accessed_at 0.
    await cache.entryAnalytics({ topN: 0, coldAfterDays: 30_000 });

    const warmCall = client.call.mock.calls.find(
      (c) => c[0] === 'FT.SEARCH' && String(c[2]).includes('@last_accessed_at:'),
    );
    expect(warmCall).toBeDefined();
    const [, cutoff] = /@last_accessed_at:\[(-?\d+) /.exec(String(warmCall![2]))!;
    expect(Number(cutoff)).toBeLessThan(0);
    expect(String(warmCall![2]).startsWith(`${HIT_AT_LEAST_ONCE} `)).toBe(true);
  });

  it('never sends a bare `*` query (Valkey Search rejects it without KNN)', async () => {
    const client = makeAnalyticsMockClient();
    const logger = { warn: vi.fn() };
    const cache = new SemanticCache({
      client: client as unknown as Valkey,
      embedFn: vi.fn(async () => [0.5, 0.5]),
      name: 'test_entry_analytics',
      logger,
      embeddingCache: { enabled: false },
      discovery: { enabled: false },
      configRefresh: { enabled: false },
    });
    await cache.initialize();

    await cache.entryAnalytics({ topN: 5 });

    const searches = client.call.mock.calls.filter((c) => c[0] === 'FT.SEARCH');
    expect(searches).toHaveLength(4); // 3 counts + 1 top-N
    for (const c of searches) {
      // Every analytics query is a field filter, never a match-all wildcard.
      expect(String(c[2])).toMatch(/^@\w+:\[/);
    }
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('warns once and falls back to the SCAN path when FT.SEARCH rejects', async () => {
    const client = makeAnalyticsMockClient();
    const baseCall = client.call.getMockImplementation()!;
    client.call.mockImplementation(async (...args: unknown[]) => {
      if (args[0] === 'FT.SEARCH') throw new Error('Unknown index name');
      return baseCall(...args);
    });
    const keys = ['cache:entry:a', 'cache:entry:b', 'cache:entry:c'];
    client.scan.mockImplementation(async () => ['0', keys]);
    client.pipeline.mockImplementation(() => ({
      hmget: vi.fn().mockReturnThis(),
      exec: vi.fn(async () => [
        [null, ['0', '0', '0', '', '']],
        [null, ['7', String(Date.now()), '0', '', '']],
        [null, ['0', '0', '0', '', '']],
      ]),
      hincrby: vi.fn().mockReturnThis(),
      hset: vi.fn().mockReturnThis(),
      call: vi.fn().mockReturnThis(),
      zadd: vi.fn().mockReturnThis(),
      zremrangebyscore: vi.fn().mockReturnThis(),
      zremrangebyrank: vi.fn().mockReturnThis(),
    }));
    const logger = { warn: vi.fn() };
    const cache = new SemanticCache({
      client: client as unknown as Valkey,
      embedFn: vi.fn(async () => [0.5, 0.5]),
      name: 'test_entry_analytics',
      logger,
      embeddingCache: { enabled: false },
      discovery: { enabled: false },
      configRefresh: { enabled: false },
    });
    await cache.initialize();

    const result = await cache.entryAnalytics({ topN: 2, coldAfterDays: 7 });

    // Counts come from the 3 scanned entries, not the FT.SEARCH mock's 15k.
    expect(result.totalEntries).toBe(3);
    expect(result.neverHitCount).toBe(2);
    expect(result.topEntries[0].hitCount).toBe(7);
    // Never-hit entries are not "hot": only the one hit entry is returned.
    expect(result.topEntries).toHaveLength(1);
    // The scan covered the whole (3-entry) keyspace, so the counts are exact.
    expect(result.sampled).toBe(false);
    expect(client.scan).toHaveBeenCalled();

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toContain('falling back');
    expect(logger.warn.mock.calls[0][0]).toContain('Unknown index name');
  });
});

describe('entryAnalytics (SCAN fallback — cap at 10k)', () => {
  it('stops at ENTRY_ANALYTICS_LIMIT and does not call hgetall beyond it', async () => {
    const keys = Array.from({ length: 12_000 }, (_, i) => `scan_test:entry:${i}`);
    const client = {
      call: vi.fn(async (...args: unknown[]) => {
        const cmd = args[0] as string;
        // FT.INFO without hit_count → _hasUsageFields = false → scan path
        if (cmd === 'FT.INFO') {
          return [
            'attributes',
            [['identifier', 'embedding', 'type', 'VECTOR', 'index', ['dimensions', '2']]],
          ];
        }
        if (cmd === 'FT.CREATE') return 'OK';
        return null;
      }),
      hgetall: vi.fn(async () => ({})), // must NOT be called — hmget pipeline is used instead
      hset: vi.fn(async () => 1),
      hincrby: vi.fn(async () => 0),
      expire: vi.fn(async () => 1),
      del: vi.fn(async () => 1),
      scan: vi.fn(async () => ['0', keys] as [string, string[]]),
      get: vi.fn(async () => null),
      getBuffer: vi.fn(async () => null),
      set: vi.fn(async () => 'OK'),
      pipeline: vi.fn(() => ({
        hmget: vi.fn().mockReturnThis(),
        exec: vi.fn(async () =>
          // Return [null, values] tuples — one per key in the batch
          Array.from({ length: Math.min(keys.length, 10_000) }, () => [
            null,
            ['0', '0', '0', '', ''], // hit_count, last_accessed_at, inserted_at, category, model
          ]),
        ),
        hincrby: vi.fn().mockReturnThis(),
        hset: vi.fn().mockReturnThis(),
      })),
      zadd: vi.fn(async () => 1),
      zrange: vi.fn(async () => []),
      nodes: vi.fn(() => null),
    };

    const cache = new SemanticCache({
      client: client as unknown as Valkey,
      embedFn: vi.fn(async () => [0.1, 0.2]),
      name: 'scan_test',
      embeddingCache: { enabled: false },
      discovery: { enabled: false },
      configRefresh: { enabled: false },
    });
    await cache.initialize();

    const result = await cache.entryAnalytics({ topN: 5 });
    expect(result.totalEntries).toBe(10_000);
    expect(result.sampled).toBe(true);

    // hgetall must never be called — we use pipelined hmget for only the 5 needed fields
    expect(client.hgetall).not.toHaveBeenCalled();

    // pipeline was used (one call per SCAN batch, not per key)
    expect(client.pipeline).toHaveBeenCalled();
    const pipelineCallCount = (client.pipeline as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(pipelineCallCount).toBeLessThan(10_000);
  });

  it('stops issuing SCANs once the 10k sample is full', async () => {
    const PAGE = 6_000;
    // Calls 1–5 return cursors '1'…'5', the 6th returns '0': a 36k keyspace.
    let scanCalls = 0;
    const scan = vi.fn(async () => {
      scanCalls++;
      const page = Array.from({ length: PAGE }, (_, i) => `scan_test:entry:${scanCalls}-${i}`);
      return [scanCalls < 6 ? String(scanCalls) : '0', page] as [string, string[]];
    });
    let hmgetCount = 0;
    const client = {
      call: vi.fn(async (...args: unknown[]) => {
        const cmd = args[0] as string;
        if (cmd === 'FT.INFO') {
          return [
            'attributes',
            [['identifier', 'embedding', 'type', 'VECTOR', 'index', ['dimensions', '2']]],
          ];
        }
        if (cmd === 'FT.CREATE') return 'OK';
        return null;
      }),
      hgetall: vi.fn(async () => ({})),
      hset: vi.fn(async () => 1),
      hincrby: vi.fn(async () => 0),
      expire: vi.fn(async () => 1),
      del: vi.fn(async () => 1),
      scan,
      get: vi.fn(async () => null),
      getBuffer: vi.fn(async () => null),
      set: vi.fn(async () => 'OK'),
      pipeline: vi.fn(() => {
        let queued = 0;
        const stub = {
          hmget: vi.fn(() => {
            queued++;
            hmgetCount++;
            return stub;
          }),
          exec: vi.fn(async () =>
            Array.from({ length: queued }, () => [null, ['0', '0', '0', '', '']]),
          ),
          hincrby: vi.fn().mockReturnThis(),
          hset: vi.fn().mockReturnThis(),
        };
        return stub;
      }),
      zadd: vi.fn(async () => 1),
      zrange: vi.fn(async () => []),
      nodes: vi.fn(() => null),
    };

    const cache = new SemanticCache({
      client: client as unknown as Valkey,
      embedFn: vi.fn(async () => [0.1, 0.2]),
      name: 'scan_test',
      embeddingCache: { enabled: false },
      discovery: { enabled: false },
      configRefresh: { enabled: false },
    });
    await cache.initialize();

    const result = await cache.entryAnalytics({ topN: 5 });

    expect(result.totalEntries).toBe(10_000);
    expect(result.sampled).toBe(true);
    expect(hmgetCount).toBe(10_000);
    // 6k + 6k ≥ 10k: the callback returns false after batch 2.
    expect(scan).toHaveBeenCalledTimes(2);
    expect(client.hgetall).not.toHaveBeenCalled();
  });
});

describe('clusterScan (early termination)', () => {
  function scanNode(pages: number) {
    let call = 0;
    return {
      scan: vi.fn(async () => {
        call++;
        return [call < pages ? String(call) : '0', [`k${call}`]] as [string, string[]];
      }),
    };
  }

  function fakeCluster(nodes: ReturnType<typeof scanNode>[]): Valkey {
    return Object.assign(Object.create(Cluster.prototype) as Cluster, {
      nodes: vi.fn(() => nodes),
    }) as unknown as Valkey;
  }

  it('scans every cursor on every node when the callback returns undefined', async () => {
    const nodes = [scanNode(3), scanNode(2)];
    const onKeys = vi.fn(async () => undefined);

    await clusterScan(fakeCluster(nodes), 'p:*', onKeys);

    expect(nodes[0].scan).toHaveBeenCalledTimes(3);
    expect(nodes[1].scan).toHaveBeenCalledTimes(2);
    expect(onKeys).toHaveBeenCalledTimes(5);
  });

  it('stops after one SCAN and skips the remaining nodes when the callback returns false', async () => {
    const nodes = [scanNode(3), scanNode(2)];
    const onKeys = vi.fn(async () => false);

    await clusterScan(fakeCluster(nodes), 'p:*', onKeys);

    expect(nodes[0].scan).toHaveBeenCalledTimes(1);
    expect(nodes[1].scan).not.toHaveBeenCalled();
    expect(onKeys).toHaveBeenCalledTimes(1);
  });
});

describe('entryAnalytics (complement counts include pre-upgrade entries)', () => {
  it('counts hashes missing hit_count / last_accessed_at as never-hit and cold', async () => {
    const TOTAL = 100;
    const HIT_AT_LEAST_ONCE = 10;
    const WARM = 5;
    const client = makeAnalyticsMockClient();
    // Hashes written before the usage fields existed match neither
    // `@hit_count:[1 +inf]` nor `@last_accessed_at:[cutoff +inf]`, so the
    // positive sets are small; `total − matched` must still count them.
    client.call.mockImplementation(async (...args: unknown[]) => {
      const cmd = args[0] as string;
      if (cmd === 'FT.INFO') {
        return [
          'attributes',
          [
            ['identifier', 'embedding', 'type', 'VECTOR', 'index', ['dimensions', '2']],
            ['identifier', 'hit_count', 'type', 'NUMERIC'],
            ['identifier', 'last_accessed_at', 'type', 'NUMERIC'],
          ],
        ];
      }
      if (cmd === 'FT.SEARCH') {
        const filter = String(args[2] ?? '*');
        const limitIdx = args.indexOf('LIMIT');
        const isCountOnly = limitIdx >= 0 && Number(args[limitIdx + 2]) === 0;
        if (isCountOnly) {
          if (filter === ALL_ENTRIES) return [String(TOTAL)];
          if (filter === '@hit_count:[1 +inf]') return [String(HIT_AT_LEAST_ONCE)];
          if (filter.includes('@last_accessed_at:')) return [String(WARM)];
          return ['0'];
        }
        return ['0']; // no top entries materialized
      }
      return 'OK';
    });

    const cache = new SemanticCache({
      client: client as unknown as Valkey,
      embedFn: vi.fn(async () => [0.5, 0.5]),
      name: 'test_entry_analytics',
      embeddingCache: { enabled: false },
      discovery: { enabled: false },
      configRefresh: { enabled: false },
    });
    await cache.initialize();

    const result = await cache.entryAnalytics({ topN: 2, coldAfterDays: 7 });

    expect(result.totalEntries).toBe(TOTAL);
    expect(result.neverHitCount).toBe(TOTAL - HIT_AT_LEAST_ONCE); // 90
    expect(result.coldEntryCount).toBe(TOTAL - WARM); // 95
    expect(result.hitAtLeastOnceCount).toBe(HIT_AT_LEAST_ONCE); // 10
  });
});

describe('entryAnalytics (option validation)', () => {
  async function initCache() {
    const client = makeAnalyticsMockClient();
    const cache = new SemanticCache({
      client: client as unknown as Valkey,
      embedFn: vi.fn(async () => [0.5, 0.5]),
      name: 'test_entry_analytics',
      embeddingCache: { enabled: false },
      discovery: { enabled: false },
      configRefresh: { enabled: false },
    });
    await cache.initialize();
    return { cache, client };
  }

  it.each([-1, 1.5, NaN, 10_001])('rejects topN=%s with a RangeError', async (topN) => {
    const { cache } = await initCache();
    await expect(cache.entryAnalytics({ topN })).rejects.toBeInstanceOf(RangeError);
  });

  it.each([-1, NaN, Number.POSITIVE_INFINITY])(
    'rejects coldAfterDays=%s with a RangeError',
    async (coldAfterDays) => {
      const { cache } = await initCache();
      await expect(cache.entryAnalytics({ coldAfterDays })).rejects.toBeInstanceOf(RangeError);
    },
  );

  it('topN 0 skips the SORTBY query and returns no top entries', async () => {
    const { cache, client } = await initCache();

    const result = await cache.entryAnalytics({ topN: 0 });

    expect(result.topEntries).toEqual([]);
    const sortByCalls = client.call.mock.calls.filter(
      (c) => c[0] === 'FT.SEARCH' && c.includes('SORTBY'),
    );
    expect(sortByCalls).toHaveLength(0);
  });
});
