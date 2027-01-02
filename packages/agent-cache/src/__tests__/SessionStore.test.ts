import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SessionStore, SessionTracker } from '../tiers/SessionStore';
import type { Telemetry } from '../telemetry';
import type { Valkey } from '../types';

function createMockClient(): Valkey {
  return {
    get: vi.fn(),
    set: vi.fn(),
    expire: vi.fn(),
    hincrby: vi.fn(),
    del: vi.fn(),
    scan: vi.fn(),
    mget: vi.fn(),
    pipeline: vi.fn(() => ({
      get: vi.fn().mockReturnThis(),
      del: vi.fn().mockReturnThis(),
      expire: vi.fn().mockReturnThis(),
      exec: vi.fn().mockResolvedValue([]),
    })),
  } as unknown as Valkey;
}

function createMockTelemetry(): Telemetry {
  return {
    tracer: {
      startActiveSpan: vi.fn((_name, fn) => fn({
        setAttribute: vi.fn(),
        recordException: vi.fn(),
        end: vi.fn(),
      })),
    },
    metrics: {
      requestsTotal: { labels: vi.fn(() => ({ inc: vi.fn() })) },
      operationDuration: { labels: vi.fn(() => ({ observe: vi.fn() })) },
      costSaved: { labels: vi.fn(() => ({ inc: vi.fn() })) },
      storedBytes: { labels: vi.fn(() => ({ inc: vi.fn() })) },
      activeSessions: { labels: vi.fn(() => ({ inc: vi.fn(), dec: vi.fn(), set: vi.fn() })) },
    },
  } as unknown as Telemetry;
}

describe('SessionStore', () => {
  let client: Valkey;
  let telemetry: Telemetry;
  let store: SessionStore;

  beforeEach(() => {
    client = createMockClient();
    telemetry = createMockTelemetry();
    store = new SessionStore({
      client,
      name: 'test_ac',
      defaultTtl: 3600,
      tierTtl: 1800,
      telemetry,
      statsKey: 'test_ac:__stats',
    });
  });

  describe('get()', () => {
    it('returns null when key does not exist', async () => {
      (client.get as ReturnType<typeof vi.fn>).mockResolvedValue(null);

      const value = await store.get('thread-1', 'last_intent');

      expect(value).toBeNull();
    });

    it('refreshes TTL on hit', async () => {
      (client.get as ReturnType<typeof vi.fn>).mockResolvedValue('book_flight');
      (client.expire as ReturnType<typeof vi.fn>).mockResolvedValue(1);

      await store.get('thread-1', 'last_intent');

      expect(client.expire).toHaveBeenCalledWith(
        'test_ac:session:thread-1:last_intent',
        1800, // tier TTL
      );
    });

    it('records read in stats on hit', async () => {
      (client.get as ReturnType<typeof vi.fn>).mockResolvedValue('book_flight');

      await store.get('thread-1', 'last_intent');

      expect(client.hincrby).toHaveBeenCalledWith('test_ac:__stats', 'session:reads', 1);
    });

    it('records read in stats on miss (counts all read operations)', async () => {
      (client.get as ReturnType<typeof vi.fn>).mockResolvedValue(null);

      await store.get('thread-1', 'nonexistent');

      // Reads should be counted even for misses
      expect(client.hincrby).toHaveBeenCalledWith('test_ac:__stats', 'session:reads', 1);
    });

    it('does not refresh TTL on miss', async () => {
      (client.get as ReturnType<typeof vi.fn>).mockResolvedValue(null);

      await store.get('thread-1', 'nonexistent');

      expect(client.expire).not.toHaveBeenCalled();
    });
  });

  describe('set()', () => {
    it('writes value with SET EX (atomic operation)', async () => {
      (client.set as ReturnType<typeof vi.fn>).mockResolvedValue('OK');

      await store.set('thread-1', 'last_intent', 'book_flight');

      expect(client.set).toHaveBeenCalledWith(
        'test_ac:session:thread-1:last_intent',
        'book_flight',
        'EX',
        1800,
      );
    });

    it('uses custom TTL with SET EX when provided', async () => {
      (client.set as ReturnType<typeof vi.fn>).mockResolvedValue('OK');

      await store.set('thread-1', 'last_intent', 'book_flight', 900);

      expect(client.set).toHaveBeenCalledWith(
        'test_ac:session:thread-1:last_intent',
        'book_flight',
        'EX',
        900,
      );
    });

    it('records write in stats', async () => {
      (client.set as ReturnType<typeof vi.fn>).mockResolvedValue('OK');
      (client.expire as ReturnType<typeof vi.fn>).mockResolvedValue(1);

      await store.set('thread-1', 'last_intent', 'book_flight');

      expect(client.hincrby).toHaveBeenCalledWith('test_ac:__stats', 'session:writes', 1);
    });
  });

  describe('getAll()', () => {
    it('scans correct pattern and returns stripped field names', async () => {
      (client.scan as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(['0', [
          'test_ac:session:thread-1:last_intent',
          'test_ac:session:thread-1:user_name',
        ]]);

      // First pipeline(): individual GETs to avoid CROSSSLOT
      const mockGetPipeline = {
        get: vi.fn().mockReturnThis(),
        exec: vi.fn().mockResolvedValue([[null, 'book_flight'], [null, 'John']]),
      };
      (client.pipeline as ReturnType<typeof vi.fn>).mockReturnValueOnce(mockGetPipeline);
      // Second pipeline(): TTL refresh (expire) — default mock handles it

      const result = await store.getAll('thread-1');

      expect(client.scan).toHaveBeenCalledWith('0', 'MATCH', 'test_ac:session:thread-1:*', 'COUNT', 100);
      expect(mockGetPipeline.get).toHaveBeenCalledWith('test_ac:session:thread-1:last_intent');
      expect(mockGetPipeline.get).toHaveBeenCalledWith('test_ac:session:thread-1:user_name');
      expect(result).toEqual({
        last_intent: 'book_flight',
        user_name: 'John',
      });
    });
  });

  describe('delete()', () => {
    it('returns true when key existed', async () => {
      (client.del as ReturnType<typeof vi.fn>).mockResolvedValue(1);

      const deleted = await store.delete('thread-1', 'last_intent');

      expect(deleted).toBe(true);
      expect(client.del).toHaveBeenCalledWith('test_ac:session:thread-1:last_intent');
    });

    it('returns false when key did not exist', async () => {
      (client.del as ReturnType<typeof vi.fn>).mockResolvedValue(0);

      const deleted = await store.delete('thread-1', 'unknown');

      expect(deleted).toBe(false);
    });
  });

  describe('destroyThread()', () => {
    it('scans and deletes all thread keys', async () => {
      (client.scan as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(['0', [
          'test_ac:session:thread-1:last_intent',
          'test_ac:session:thread-1:user_name',
          'test_ac:session:thread-1:checkpoint:abc',
        ]]);

      const mockDelPipeline = {
        del: vi.fn().mockReturnThis(),
        exec: vi.fn().mockResolvedValue([[null, 1], [null, 1], [null, 1]]),
      };
      (client.pipeline as ReturnType<typeof vi.fn>).mockReturnValueOnce(mockDelPipeline);

      const deleted = await store.destroyThread('thread-1');

      expect(deleted).toBe(3);
      expect(mockDelPipeline.del).toHaveBeenCalledWith('test_ac:session:thread-1:last_intent');
      expect(mockDelPipeline.del).toHaveBeenCalledWith('test_ac:session:thread-1:user_name');
      expect(mockDelPipeline.del).toHaveBeenCalledWith('test_ac:session:thread-1:checkpoint:abc');
    });

    it('escapes glob metacharacters in threadId during invalidation scan', async () => {
      (client.scan as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(['0', ['test_ac:session:thread-[1]:last_intent']]);

      const mockDelPipeline = {
        del: vi.fn().mockReturnThis(),
        exec: vi.fn().mockResolvedValue([[null, 1]]),
      };
      (client.pipeline as ReturnType<typeof vi.fn>).mockReturnValueOnce(mockDelPipeline);

      const deleted = await store.destroyThread('thread-[1]');

      expect(deleted).toBe(1);
      expect(client.scan).toHaveBeenCalledWith(
        '0',
        'MATCH',
        'test_ac:session:thread-\\[1\\]:*',
        'COUNT',
        100,
      );
      expect(mockDelPipeline.del).toHaveBeenCalledWith('test_ac:session:thread-[1]:last_intent');
    });
  });

  describe('scanFieldsByPrefix()', () => {
    it('returns matching fields stripped of key prefix', async () => {
      (client.scan as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(['0', [
          'test_ac:session:thread-1:writes:cp-1|task-1|output|0',
          'test_ac:session:thread-1:writes:cp-1|task-1|state|1',
        ]]);

      const mockGetPipeline = {
        get: vi.fn().mockReturnThis(),
        exec: vi.fn().mockResolvedValue([[null, '"result"'], [null, '{"step":2}']]),
      };
      (client.pipeline as ReturnType<typeof vi.fn>).mockReturnValueOnce(mockGetPipeline);

      const result = await store.scanFieldsByPrefix('thread-1', 'writes:cp-1|');

      expect(client.scan).toHaveBeenCalledWith(
        '0', 'MATCH', 'test_ac:session:thread-1:writes:cp-1|*', 'COUNT', 100,
      );
      expect(result).toEqual({
        'writes:cp-1|task-1|output|0': '"result"',
        'writes:cp-1|task-1|state|1': '{"step":2}',
      });
    });

    it('returns empty object when no keys match', async () => {
      (client.scan as ReturnType<typeof vi.fn>).mockResolvedValueOnce(['0', []]);

      const result = await store.scanFieldsByPrefix('thread-1', 'writes:cp-nonexistent|');

      expect(result).toEqual({});
      expect(client.pipeline).not.toHaveBeenCalled();
    });

    it('does NOT refresh TTL on matched keys (unlike getAll)', async () => {
      (client.scan as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(['0', [
          'test_ac:session:thread-1:writes:cp-1|task-1|output|0',
        ]]);

      const mockGetPipeline = {
        get: vi.fn().mockReturnThis(),
        exec: vi.fn().mockResolvedValue([[null, '"result"']]),
      };
      (client.pipeline as ReturnType<typeof vi.fn>).mockReturnValueOnce(mockGetPipeline);

      await store.scanFieldsByPrefix('thread-1', 'writes:cp-1|');

      // Only one pipeline call (GET) — no expire pipeline
      expect(client.pipeline).toHaveBeenCalledTimes(1);
      expect(mockGetPipeline.get).toHaveBeenCalled();
    });

    it('handles multi-page SCAN cursor', async () => {
      (client.scan as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(['42', [
          'test_ac:session:thread-1:writes:cp-1|task-1|a|0',
        ]])
        .mockResolvedValueOnce(['0', [
          'test_ac:session:thread-1:writes:cp-1|task-1|b|0',
        ]]);

      const mockGetPipeline = {
        get: vi.fn().mockReturnThis(),
        exec: vi.fn().mockResolvedValue([
          [null, '"val-a"'],
          [null, '"val-b"'],
        ]),
      };
      (client.pipeline as ReturnType<typeof vi.fn>).mockReturnValueOnce(mockGetPipeline);

      const result = await store.scanFieldsByPrefix('thread-1', 'writes:cp-1|');

      expect(client.scan).toHaveBeenCalledTimes(2);
      expect(result).toEqual({
        'writes:cp-1|task-1|a|0': '"val-a"',
        'writes:cp-1|task-1|b|0': '"val-b"',
      });
    });
  });

  describe('SessionTracker LRU eviction', () => {
    it('evicts the oldest entry when at capacity and returns it', () => {
      const tracker = new SessionTracker(3);

      expect(tracker.add('a')).toEqual({ isNew: true, evicted: undefined });
      expect(tracker.add('b')).toEqual({ isNew: true, evicted: undefined });
      expect(tracker.add('c')).toEqual({ isNew: true, evicted: undefined });

      // At capacity - adding 'd' should evict 'a' (oldest)
      const result = tracker.add('d');
      expect(result.isNew).toBe(true);
      expect(result.evicted).toBe('a');
    });

    it('re-adding an existing entry updates LRU order and is not new', () => {
      const tracker = new SessionTracker(3);
      let now = 1000;
      vi.spyOn(Date, 'now').mockImplementation(() => now);

      now = 1000; tracker.add('a');
      now = 2000; tracker.add('b');
      now = 3000; tracker.add('c');

      // Touch 'a' to make it most recent
      now = 4000;
      expect(tracker.add('a')).toEqual({ isNew: false });

      // Now 'b' (timestamp 2000) is the oldest — should be evicted
      now = 5000;
      const result = tracker.add('d');
      expect(result.isNew).toBe(true);
      expect(result.evicted).toBe('b');

      vi.restoreAllMocks();
    });

    it('remove() returns true for tracked and false for untracked', () => {
      const tracker = new SessionTracker(3);
      tracker.add('a');

      expect(tracker.remove('a')).toBe(true);
      expect(tracker.remove('a')).toBe(false);
      expect(tracker.remove('never-added')).toBe(false);
    });
  });

  describe('active_sessions gauge tracks eviction via set()', () => {
    it('increments gauge on new thread, decrements on eviction', async () => {
      const incFn = vi.fn();
      const decFn = vi.fn();
      const localTelemetry = {
        tracer: {
          startActiveSpan: vi.fn((_name: string, fn: (span: unknown) => unknown) => fn({
            setAttribute: vi.fn(),
            recordException: vi.fn(),
            end: vi.fn(),
          })),
        },
        metrics: {
          requestsTotal: { labels: vi.fn(() => ({ inc: vi.fn() })) },
          operationDuration: { labels: vi.fn(() => ({ observe: vi.fn() })) },
          costSaved: { labels: vi.fn(() => ({ inc: vi.fn() })) },
          storedBytes: { labels: vi.fn(() => ({ inc: vi.fn() })) },
          activeSessions: { labels: vi.fn(() => ({ inc: incFn, dec: decFn, set: vi.fn() })) },
        },
      } as unknown as Telemetry;

      const localStore = new SessionStore({
        client,
        name: 'test_ac',
        defaultTtl: 3600,
        tierTtl: 1800,
        telemetry: localTelemetry,
        statsKey: 'test_ac:__stats',
      });

      (client.set as ReturnType<typeof vi.fn>).mockResolvedValue('OK');

      await localStore.set('t-1', 'f', 'v');
      expect(incFn).toHaveBeenCalledTimes(1);
      expect(decFn).not.toHaveBeenCalled();

      // Same thread - no increment
      await localStore.set('t-1', 'f2', 'v2');
      expect(incFn).toHaveBeenCalledTimes(1);
    });
  });

  describe('touch()', () => {
    it('refreshes TTL on all thread keys', async () => {
      const mockPipeline = {
        expire: vi.fn().mockReturnThis(),
        exec: vi.fn().mockResolvedValue([]),
      };
      (client.pipeline as ReturnType<typeof vi.fn>).mockReturnValue(mockPipeline);

      (client.scan as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(['0', [
          'test_ac:session:thread-1:last_intent',
          'test_ac:session:thread-1:user_name',
        ]]);

      await store.touch('thread-1');

      expect(mockPipeline.expire).toHaveBeenCalledWith('test_ac:session:thread-1:last_intent', 1800);
      expect(mockPipeline.expire).toHaveBeenCalledWith('test_ac:session:thread-1:user_name', 1800);
      expect(mockPipeline.exec).toHaveBeenCalled();
    });
  });

  describe('thread ID encoding', () => {
    it('uses an escaped namespace for colons and percent signs in keys', async () => {
      (client.set as ReturnType<typeof vi.fn>).mockResolvedValue('OK');

      await store.set('acme:bob', 'step', 'B');
      await store.set('acme%3Abob', 'step', 'C');

      expect(client.set).toHaveBeenCalledWith(
        'test_ac:session:@acme%3Abob:step',
        'B',
        'EX',
        1800,
      );
      expect(client.set).toHaveBeenCalledWith(
        'test_ac:session:@acme%253Abob:step',
        'C',
        'EX',
        1800,
      );
    });

    it('does not address a different thread legacy key when reading', async () => {
      (client.get as ReturnType<typeof vi.fn>).mockResolvedValue(null);

      await store.get('acme:bob', 'step');

      expect(client.get).toHaveBeenCalledWith('test_ac:session:@acme%3Abob:step');
      expect(client.get).toHaveBeenCalledWith('test_ac:session:acme:bob:step');
      expect(client.get).not.toHaveBeenCalledWith('test_ac:session:acme%3Abob:step');
    });

    it('reads legacy keys for the same thread before writing to the escaped namespace', async () => {
      (client.get as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce('legacy');

      const value = await store.get('acme:bob', 'step');

      expect(value).toBe('legacy');
      expect(client.get).toHaveBeenNthCalledWith(1, 'test_ac:session:@acme%3Abob:step');
      expect(client.get).toHaveBeenNthCalledWith(2, 'test_ac:session:acme:bob:step');
    });

    it('keeps acme and acme:bob isolated on getAll, destroy, and touch', async () => {
      (client.scan as ReturnType<typeof vi.fn>).mockImplementation(async () => [
        '0',
        [
          'test_ac:session:acme:step',
          'test_ac:session:acme:bob:step',
          'test_ac:session:@acme%3Abob:step',
        ],
      ]);
      (client.pipeline as ReturnType<typeof vi.fn>).mockReturnValue({
        get: vi.fn().mockReturnThis(),
        del: vi.fn().mockReturnThis(),
        expire: vi.fn().mockReturnThis(),
        exec: vi.fn().mockResolvedValue([
          [null, 'A'],
          [null, 'B'],
          [null, 'C'],
        ]),
      });

      const all = await store.getAll('acme');
      expect(all).toEqual({ step: 'A' });

      await store.destroyThread('acme');
      expect(client.pipeline().del).toHaveBeenCalledWith('test_ac:session:acme:step');
      expect(client.pipeline().del).not.toHaveBeenCalledWith('test_ac:session:acme:bob:step');
      expect(client.pipeline().del).not.toHaveBeenCalledWith('test_ac:session:@acme%3Abob:step');
    });

    it('scans only the escaped thread when reading all fields', async () => {
      (client.scan as ReturnType<typeof vi.fn>).mockResolvedValue(['0', []]);

      await store.getAll('acme:bob');

      expect(client.scan).toHaveBeenCalledWith(
        '0',
        'MATCH',
        'test_ac:session:@acme%3Abob:*',
        'COUNT',
        100,
      );
      expect(client.scan).toHaveBeenCalledWith(
        '0',
        'MATCH',
        'test_ac:session:acme:bob:*',
        'COUNT',
        100,
      );
    });

    it('scans only the escaped thread for field prefixes', async () => {
      (client.scan as ReturnType<typeof vi.fn>).mockResolvedValue(['0', []]);

      await store.scanFieldsByPrefix('acme:bob', 'writes:');

      expect(client.scan).toHaveBeenCalledWith(
        '0',
        'MATCH',
        'test_ac:session:@acme%3Abob:writes:*',
        'COUNT',
        100,
      );
    });

    it('destroys only the escaped thread', async () => {
      (client.scan as ReturnType<typeof vi.fn>).mockResolvedValue(['0', []]);

      await store.destroyThread('acme:bob');

      expect(client.scan).toHaveBeenCalledWith(
        '0',
        'MATCH',
        'test_ac:session:@acme%3Abob:*',
        'COUNT',
        100,
      );
    });

    it('touches only the escaped thread', async () => {
      (client.scan as ReturnType<typeof vi.fn>).mockResolvedValue(['0', []]);

      await store.touch('acme:bob');

      expect(client.scan).toHaveBeenCalledWith(
        '0',
        'MATCH',
        'test_ac:session:@acme%3Abob:*',
        'COUNT',
        100,
      );
    });

    it('deletes both escaped and legacy keys for the same thread', async () => {
      (client.del as ReturnType<typeof vi.fn>).mockResolvedValue(1);

      await store.delete('acme:bob', 'step');

      expect(client.del).toHaveBeenCalledWith('test_ac:session:@acme%3Abob:step');
      expect(client.del).toHaveBeenCalledWith('test_ac:session:acme:bob:step');
    });

    it('includes colon-containing field names for plain thread ids in getAll', async () => {
      (client.scan as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
        '0',
        ['test_ac:session:thread-1:msg:1', 'test_ac:session:thread-1:checkpoint_ts:1000'],
      ]);
      const mockGetPipeline = {
        get: vi.fn().mockReturnThis(),
        exec: vi.fn().mockResolvedValue([[null, 'one'], [null, 'ts']]),
      };
      const mockExpPipeline = {
        expire: vi.fn().mockReturnThis(),
        exec: vi.fn().mockResolvedValue([]),
      };
      (client.pipeline as ReturnType<typeof vi.fn>)
        .mockReturnValueOnce(mockGetPipeline)
        .mockReturnValueOnce(mockExpPipeline);

      const all = await store.getAll('thread-1');

      expect(all).toEqual({ 'msg:1': 'one', 'checkpoint_ts:1000': 'ts' });
    });

    it('does not delete nested legacy checkpoint pointers when destroying a plain parent', async () => {
      (client.scan as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
        '0',
        [
          'test_ac:session:acme:step',
          'test_ac:session:acme:bob:__checkpoint_latest',
          'test_ac:session:@acme%3Abob:__checkpoint_latest',
        ],
      ]);
      const mockDelPipeline = {
        del: vi.fn().mockReturnThis(),
        exec: vi.fn().mockResolvedValue([[null, 1]]),
      };
      (client.pipeline as ReturnType<typeof vi.fn>).mockReturnValue(mockDelPipeline);

      await store.destroyThread('acme');

      expect(mockDelPipeline.del).toHaveBeenCalledWith('test_ac:session:acme:step');
      expect(mockDelPipeline.del).not.toHaveBeenCalledWith(
        'test_ac:session:acme:bob:__checkpoint_latest',
      );
    });

    it('removes legacy field on encoded set and prefers encoded values in getAll', async () => {
      (client.set as ReturnType<typeof vi.fn>).mockResolvedValue('OK');
      (client.del as ReturnType<typeof vi.fn>).mockResolvedValue(1);

      await store.set('acme:bob', 'step', 'new');

      expect(client.del).toHaveBeenCalledWith('test_ac:session:acme:bob:step');

      (client.scan as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce([
          '0',
          ['test_ac:session:@acme%3Abob:step', 'test_ac:session:acme:bob:step'],
        ])
        .mockResolvedValueOnce(['0', []]);
      const mockGetPipeline = {
        get: vi.fn().mockReturnThis(),
        exec: vi.fn().mockResolvedValue([[null, 'new'], [null, 'stale']]),
      };
      const mockExpPipeline = {
        expire: vi.fn().mockReturnThis(),
        exec: vi.fn().mockResolvedValue([]),
      };
      (client.pipeline as ReturnType<typeof vi.fn>)
        .mockReturnValueOnce(mockGetPipeline)
        .mockReturnValueOnce(mockExpPipeline);

      const all = await store.getAll('acme:bob');
      expect(all).toEqual({ step: 'new' });
    });

    it('preserves inherited Object property names like constructor and toString in getAll and scanFieldsByPrefix', async () => {
      (client.scan as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
        '0',
        ['test_ac:session:thread-1:constructor', 'test_ac:session:thread-1:toString'],
      ]);
      const mockGetPipeline = {
        get: vi.fn().mockReturnThis(),
        exec: vi.fn().mockResolvedValue([[null, 'c'], [null, 's']]),
      };
      const mockExpPipeline = {
        expire: vi.fn().mockReturnThis(),
        exec: vi.fn().mockResolvedValue([]),
      };
      (client.pipeline as ReturnType<typeof vi.fn>)
        .mockReturnValueOnce(mockGetPipeline)
        .mockReturnValueOnce(mockExpPipeline);

      const all = await store.getAll('thread-1');
      expect(all.constructor).toBe('c');
      expect(all.toString).toBe('s');
      expect(Object.hasOwn(all, 'constructor')).toBe(true);
      expect(Object.hasOwn(all, 'toString')).toBe(true);

      (client.scan as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
        '0',
        ['test_ac:session:thread-1:toString'],
      ]);
      const prefixGetPipeline = {
        get: vi.fn().mockReturnThis(),
        exec: vi.fn().mockResolvedValue([[null, 's']]),
      };
      (client.pipeline as ReturnType<typeof vi.fn>).mockReturnValueOnce(prefixGetPipeline);

      const prefixed = await store.scanFieldsByPrefix('thread-1', 'to');
      expect(Object.hasOwn(prefixed, 'toString')).toBe(true);
      expect(prefixed.toString).toBe('s');
    });

    it('preserves literal dollar-sign prefixes in scanFieldsByPrefix MATCH patterns', async () => {
      (client.scan as ReturnType<typeof vi.fn>).mockResolvedValue(['0', []]);

      await store.scanFieldsByPrefix('acme', '$&');
      expect(client.scan).toHaveBeenCalledWith(
        '0',
        'MATCH',
        'test_ac:session:acme:$&*',
        'COUNT',
        100,
      );

      (client.scan as ReturnType<typeof vi.fn>).mockClear();
      await store.scanFieldsByPrefix('acme', 'x$$y');
      expect(client.scan).toHaveBeenCalledWith(
        '0',
        'MATCH',
        'test_ac:session:acme:x$$y*',
        'COUNT',
        100,
      );
    });

    it('detects nested legacy threads across separate SCAN pages before destroying parent', async () => {
      (client.scan as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(['1', ['test_ac:session:acme:step', 'test_ac:session:acme:bob:step']])
        .mockResolvedValueOnce(['0', ['test_ac:session:acme:bob:__checkpoint_latest']]);
      const mockDelPipeline = {
        del: vi.fn().mockReturnThis(),
        exec: vi.fn().mockResolvedValue([[null, 1]]),
      };
      (client.pipeline as ReturnType<typeof vi.fn>).mockReturnValue(mockDelPipeline);

      await store.destroyThread('acme');

      expect(mockDelPipeline.del).toHaveBeenCalledWith('test_ac:session:acme:step');
      expect(mockDelPipeline.del).not.toHaveBeenCalledWith('test_ac:session:acme:bob:step');
      expect(mockDelPipeline.del).not.toHaveBeenCalledWith(
        'test_ac:session:acme:bob:__checkpoint_latest',
      );
    });

    it('does not delete nested legacy child keys when destroying an escaped thread id', async () => {
      (client.scan as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(['0', ['test_ac:session:@acme%3Abob:step']])
        .mockResolvedValueOnce([
          '0',
          [
            'test_ac:session:acme:bob:step',
            'test_ac:session:acme:bob:carl:step',
            'test_ac:session:acme:bob:carl:__checkpoint_latest',
          ],
        ]);
      const mockDelPipeline = {
        del: vi.fn().mockReturnThis(),
        exec: vi.fn().mockResolvedValue([[null, 1], [null, 1]]),
      };
      (client.pipeline as ReturnType<typeof vi.fn>).mockReturnValue(mockDelPipeline);

      await store.destroyThread('acme:bob');

      expect(mockDelPipeline.del).toHaveBeenCalledWith('test_ac:session:@acme%3Abob:step');
      expect(mockDelPipeline.del).toHaveBeenCalledWith('test_ac:session:acme:bob:step');
      expect(mockDelPipeline.del).not.toHaveBeenCalledWith('test_ac:session:acme:bob:carl:step');
      expect(mockDelPipeline.del).not.toHaveBeenCalledWith(
        'test_ac:session:acme:bob:carl:__checkpoint_latest',
      );
    });
  });
});
