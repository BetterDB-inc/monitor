import type Valkey from 'iovalkey';
import { ScanOptions, ScanResult, ScanTarget, UnlinkResult } from './types';

/**
 * Adapt a raw iovalkey client into a ScanTarget the pure engine can drive.
 * Works for a standalone connection or a per-primary client in a cluster
 * fan-out.
 */
export function createValkeyScanTarget(name: string, client: Valkey): ScanTarget {
  return {
    name,
    async scan(cursor: string, opts: ScanOptions): Promise<ScanResult> {
      const args: string[] = [cursor, 'MATCH', opts.match, 'COUNT', String(opts.count)];
      if (opts.type) args.push('TYPE', opts.type);

      const reply = (await client.call('SCAN', ...args)) as [string, string[]];
      const nextCursor = Array.isArray(reply) ? String(reply[0]) : '0';
      const keys = Array.isArray(reply) && Array.isArray(reply[1]) ? reply[1].map(String) : [];
      return { cursor: nextCursor, keys };
    },
    async unlink(keys: string[]): Promise<UnlinkResult> {
      const result: UnlinkResult = { removed: 0, failed: 0, error: null };
      if (keys.length === 0) return result;

      // Delete one key per pipelined command rather than a single variadic
      // UNLINK. A batch from SCAN spans many hash slots, and in cluster mode a
      // multi-key command whose keys don't share a slot is rejected with
      // CROSSSLOT — even when the node owns every slot involved. Per-key
      // deletes avoid that while still costing a single round-trip.
      const pipeline = client.pipeline();
      for (const key of keys) pipeline.unlink(key);
      const replies = await pipeline.exec();
      if (!replies) throw new Error('UNLINK pipeline returned no replies');

      // exec() resolves even when commands fail: a replica answers READONLY, an ACL NOPERM,
      // and a node whose slot has moved away MOVED. Each of those keys is still there.
      for (const [err, reply] of replies) {
        if (err) {
          result.failed += 1;
          result.error ??= err.message;
        } else if (typeof reply === 'number') {
          result.removed += reply;
        }
      }
      return result;
    },
  };
}
