import type { SessionListResponse, SessionSummary } from '@betterdb/shared';
import type { DatabasePort } from '../common/interfaces/database-port.interface';
import { globMatches } from './glob-match';
import type { PresetDefinition } from './presets/types';
import {
  isReadable,
  ownerOf,
  PrimaryClients,
  PrimaryRoute,
  readable,
  ReadableRoute,
  union,
  unreadable,
  withPrimaries,
} from './primary-nodes';

export const DEFAULT_KEY_CAP = 10000;
export const DEFAULT_BATCH = 1000;
export const DEFAULT_SESSION_SCAN_PAGES = 1000;
const SCAN_COUNT = 1000;

type PipelineResult = [Error | null, unknown] | undefined;

interface KeyMeta {
  memory: number | null;
  idle: number | null;
  idleUntracked: boolean;
  pttl: number;
}

interface ScanOutcome {
  keys: string[];
  exhausted: boolean;
  overflowed: boolean;
  pagesScanned: number;
}

interface NodeKeys {
  route: ReadableRoute;
  keys: string[];
}

interface ScanAllOutcome {
  nodes: NodeKeys[];
  scannedKeys: number;
  truncated: boolean;
  failed: Set<PrimaryRoute>;
}

export interface SessionKeysResult {
  keys: string[];
  truncated: boolean;
  failed: Set<PrimaryRoute>;
}

type KeyFilter = (key: string) => boolean;

const acceptAll: KeyFilter = () => true;

interface ScanLimits {
  keyCap: number;
  pages: number;
}

async function scanNode(
  { client }: ReadableRoute,
  pattern: string,
  limit: number,
  pages: number,
  accept: KeyFilter,
  seen: Set<string>,
): Promise<ScanOutcome> {
  const keys: string[] = [];
  let cursor = '0';
  let overflowed = false;
  let scanned = 0;
  do {
    const [next, page] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', SCAN_COUNT);
    cursor = next;
    scanned++;
    for (const key of page) {
      if (!accept(key) || seen.has(key)) continue;
      if (keys.length >= limit) {
        overflowed = true;
        break;
      }
      seen.add(key);
      keys.push(key);
    }
  } while (cursor !== '0' && !overflowed && scanned < pages);
  return { keys, exhausted: cursor === '0' && !overflowed, overflowed, pagesScanned: scanned };
}

async function scanAll(
  routes: ReadableRoute[],
  pattern: string,
  limits: ScanLimits,
  accept: KeyFilter = acceptAll,
  seen: Set<string> = new Set<string>(),
  remainingPagesByRoute?: Map<ReadableRoute, number>,
): Promise<ScanAllOutcome> {
  const nodes: NodeKeys[] = [];
  let scannedKeys = 0;
  let truncated = false;
  const failed = new Set<PrimaryRoute>();
  let lastError: unknown;

  for (const route of routes) {
    const pageLimit = remainingPagesByRoute?.get(route) ?? limits.pages;
    if (pageLimit <= 0) {
      truncated = true;
      continue;
    }
    try {
      const { keys, exhausted, overflowed, pagesScanned } = await scanNode(
        route,
        pattern,
        limits.keyCap - scannedKeys,
        pageLimit,
        accept,
        seen,
      );
      if (remainingPagesByRoute) {
        remainingPagesByRoute.set(route, Math.max(0, pageLimit - pagesScanned));
      }
      scannedKeys += keys.length;
      nodes.push({ route, keys });
      truncated ||= !exhausted;
      if (overflowed) break;
    } catch (err) {
      failed.add(route);
      lastError = err;
    }
  }

  if (nodes.length === 0 && lastError !== undefined) throw lastError;
  return { nodes, scannedKeys, truncated, failed };
}

const numberOf = (r: PipelineResult): number | null =>
  r && !r[0] && typeof r[1] === 'number' ? r[1] : null;

const isLfuError = (r: PipelineResult): boolean =>
  r?.[0] instanceof Error && r[0].message.includes('LFU');

async function fetchMeta(
  { client }: ReadableRoute,
  keys: string[],
  batch: number,
): Promise<Map<string, KeyMeta>> {
  const meta = new Map<string, KeyMeta>();
  for (let start = 0; start < keys.length; start += batch) {
    const slice = keys.slice(start, start + batch);
    const pipeline = client.pipeline();
    for (const key of slice) {
      pipeline.type(key);
      pipeline.pttl(key);
      pipeline.memory('USAGE', key);
      pipeline.object('IDLETIME', key);
    }
    const results = (await pipeline.exec()) ?? [];
    slice.forEach((key, i) => {
      const [type, pttl, memory, idle] = results.slice(i * 4, i * 4 + 4) as PipelineResult[];
      if (!type || type[0] || type[1] === 'none') return;
      const ttl = numberOf(pttl);
      if (ttl === -2) return;
      meta.set(key, {
        memory: numberOf(memory),
        idle: numberOf(idle),
        idleUntracked: isLfuError(idle),
        pttl: ttl ?? -1,
      });
    });
  }
  return meta;
}

const minOrNull = (a: number | null, b: number | null) =>
  a === null ? b : b === null ? a : Math.min(a, b);

function summarise(sessionId: string, keys: KeyMeta[]): SessionSummary {
  return keys.reduce<SessionSummary>(
    (acc, k) => ({
      ...acc,
      memoryBytes: acc.memoryBytes + (k.memory ?? 0),
      unmeasuredKeys: acc.unmeasuredKeys + (k.memory === null ? 1 : 0),
      idleSeconds: minOrNull(acc.idleSeconds, k.idle),
      ttlMs: k.pttl > 0 ? minOrNull(acc.ttlMs, k.pttl) : acc.ttlMs,
    }),
    {
      sessionId,
      keyCount: keys.length,
      memoryBytes: 0,
      unmeasuredKeys: 0,
      idleSeconds: null,
      ttlMs: null,
    },
  );
}

export async function scanSessions(
  db: DatabasePort,
  pattern: string,
  preset: PresetDefinition,
  opts: { keyCap?: number; batch?: number } = {},
): Promise<SessionListResponse> {
  const keyCap = opts.keyCap ?? DEFAULT_KEY_CAP;
  const batch = opts.batch ?? DEFAULT_BATCH;

  return withPrimaries(db, async (primaries) => {
    const scan = await scanAll(readable(primaries), pattern, {
      keyCap,
      pages: Number.POSITIVE_INFINITY,
    });
    const grouped = new Map<string, KeyMeta[]>();
    let idleUntracked = false;
    const failed = union(unreadable(primaries), scan.failed);
    let lastError: unknown;
    let succeeded = 0;

    for (const { route, keys } of scan.nodes) {
      try {
        const sessionKeys = keys.filter((key) => preset.sessionIdOf(key) !== null);
        const meta = await fetchMeta(route, sessionKeys, batch);
        for (const [key, m] of meta) {
          const sessionId = preset.sessionIdOf(key) as string;
          idleUntracked ||= m.idleUntracked;
          const list = grouped.get(sessionId) ?? [];
          list.push(m);
          grouped.set(sessionId, list);
        }
        succeeded++;
      } catch (err) {
        failed.add(route);
        lastError = err;
      }
    }

    if (succeeded === 0 && lastError !== undefined) throw lastError;

    return {
      sessions: [...grouped].map(([id, keys]) => summarise(id, keys)),
      scannedKeys: scan.scannedKeys,
      truncated: scan.truncated,
      partial: failed.size > 0,
      failedNodes: failed.size,
      idleUntracked,
    };
  });
}

async function lookupKey(
  primaries: PrimaryClients,
  pattern: string,
  key: string,
): Promise<SessionKeysResult> {
  const none = { keys: [], truncated: false, failed: new Set<PrimaryRoute>() };
  if (!globMatches(pattern, key)) return none;
  const route = ownerOf(primaries, key);
  if (!isReadable(route)) return { ...none, failed: new Set([route]) };
  try {
    return { ...none, keys: (await route.client.exists(key)) > 0 ? [key] : [] };
  } catch {
    return { ...none, failed: new Set([route]) };
  }
}

export async function keysForSessionOn(
  primaries: PrimaryClients,
  pattern: string,
  preset: PresetDefinition,
  sessionId: string,
  keyCap: number = DEFAULT_KEY_CAP,
  pages: number = DEFAULT_SESSION_SCAN_PAGES,
): Promise<SessionKeysResult> {
  const lookup = preset.sessionLookup?.(sessionId);
  if (lookup && 'key' in lookup) return lookupKey(primaries, pattern, lookup.key);

  const matchPatterns =
    lookup && 'matches' in lookup ? lookup.matches : [lookup?.match ?? pattern];

  const allKeys: string[] = [];
  const seen = new Set<string>();
  const readableRoutes = readable(primaries);
  const remainingPagesByRoute = new Map<ReadableRoute, number>(
    readableRoutes.map((route) => [route, pages]),
  );
  let remainingKeys = keyCap;
  let truncated = false;
  const failed = new Set(unreadable(primaries));
  let succeededPatterns = 0;
  let lastError: unknown;

  for (const matchPattern of matchPatterns) {
    if (remainingKeys <= 0) {
      truncated = true;
      break;
    }
    try {
      const scan = await scanAll(
        readableRoutes,
        matchPattern,
        { keyCap: remainingKeys, pages },
        (key) => preset.sessionIdOf(key) === sessionId && (!lookup || globMatches(pattern, key)),
        seen,
        remainingPagesByRoute,
      );
      succeededPatterns++;
      const batchKeys = scan.nodes.flatMap(({ keys }) => keys);
      allKeys.push(...batchKeys);
      remainingKeys -= scan.scannedKeys;
      truncated = truncated || scan.truncated;
      for (const route of scan.failed) failed.add(route);
    } catch (err) {
      lastError = err;
      for (const route of readableRoutes) failed.add(route);
    }
  }

  if (succeededPatterns === 0 && lastError !== undefined) throw lastError;

  return {
    keys: allKeys,
    truncated,
    failed: union(unreadable(primaries), failed),
  };
}
