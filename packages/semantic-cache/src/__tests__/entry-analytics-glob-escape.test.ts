/**
 * entryAnalytics() SCAN fallback must glob-escape the cache name, like flush()
 * (#577). Otherwise a cache named `app?` also counts another cache's
 * `appX:entry:*` keys in its totals and top entries.
 */
import { describe, it, expect, vi } from 'vitest';
import { SemanticCache } from '../SemanticCache';
import type { Valkey } from '../types';

/** Minimal Valkey glob matcher (`*`, `?`, `[...]`, backslash escapes). */
function globToRegExp(pattern: string): RegExp {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\' && i + 1 < pattern.length) {
      i++;
      re += pattern[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    } else if (ch === '*') {
      re += '.*';
    } else if (ch === '?') {
      re += '.';
    } else if (ch === '[') {
      const end = pattern.indexOf(']', i + 1);
      if (end === -1) {
        re += '\\[';
      } else {
        re += `[${pattern.slice(i + 1, end)}]`;
        i = end;
      }
    } else {
      re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`, 's');
}

// Own entry was hit 3 times; the other cache's entry was hit 99 times.
const HASHES: Record<string, Record<string, string>> = {
  'app?:entry:1': { hit_count: '3', last_accessed_at: String(Date.now()), inserted_at: '1' },
  'appX:entry:1': { hit_count: '99', last_accessed_at: String(Date.now()), inserted_at: '1' },
};

function makeClient() {
  const scanPatterns: string[] = [];
  const client = {
    // Legacy index: no hit_count / last_accessed_at, so analytics takes the SCAN path.
    call: vi.fn(async (...args: unknown[]) => {
      if (args[0] === 'FT.INFO') {
        return [
          'attributes',
          [['identifier', 'embedding', 'type', 'VECTOR', 'index', ['dimensions', '2']]],
        ];
      }
      return 'OK';
    }),
    scan: vi.fn(async (_cursor: string, _match: string, pattern: string) => {
      scanPatterns.push(pattern);
      const re = globToRegExp(pattern);
      return ['0', Object.keys(HASHES).filter((k) => re.test(k))];
    }),
    pipeline: vi.fn(() => {
      const queued: Array<{ key: string; fields: string[] }> = [];
      const stub = {
        hmget: vi.fn((key: string, ...fields: string[]) => {
          queued.push({ key, fields });
          return stub;
        }),
        exec: vi.fn(async () =>
          queued.map(({ key, fields }) => [null, fields.map((f) => HASHES[key]?.[f] ?? null)]),
        ),
      };
      return stub;
    }),
    hget: vi.fn(async () => null),
    hset: vi.fn(async () => 1),
    hgetall: vi.fn(async () => ({})),
    get: vi.fn(async () => null),
    set: vi.fn(async () => 'OK'),
    del: vi.fn(async () => 1),
    expire: vi.fn(async () => 1),
    nodes: vi.fn(() => null),
  };
  return { client, scanPatterns };
}

describe('entryAnalytics() SCAN fallback with glob metacharacters in the cache name', () => {
  it("escapes the name and counts only this cache's entries", async () => {
    const { client, scanPatterns } = makeClient();
    const cache = new SemanticCache({
      name: 'app?',
      client: client as unknown as Valkey,
      embedFn: vi.fn(async () => [0.1, 0.2]),
      logger: { warn: vi.fn() },
      embeddingCache: { enabled: false },
      discovery: { enabled: false },
      configRefresh: { enabled: false },
    });
    await cache.initialize();

    const a = await cache.entryAnalytics({ topN: 5 });

    expect(scanPatterns).toEqual(['app\\?:entry:*']);
    expect(a.totalEntries).toBe(1);
    expect(a.topEntries.map((e) => e.key)).toEqual(['app?:entry:1']);
    expect(a.topEntries[0].hitCount).toBe(3);
  });
});
