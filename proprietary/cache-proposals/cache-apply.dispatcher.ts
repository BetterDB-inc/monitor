import { Injectable, Logger } from '@nestjs/common';
import {
  AGENT_CACHE,
  SEMANTIC_CACHE,
  escapeGlob,
  type AgentInvalidatePayload,
  type AgentToolTtlAdjustPayload,
  type SemanticInvalidatePayload,
  type SemanticThresholdAdjustPayload,
  type StoredCacheProposal,
} from '@betterdb/shared';
import {
  AiKeyRouter,
  type AiKeyWriter,
  type PrimaryCommands,
} from '@app/ai-observability/ai-key-router.service';
import { CacheResolverService, type ResolvedCache } from './cache-resolver.service';
import { ApplyFailedError } from './errors';
import type { TuningMetricsSnapshot } from './cache-readonly.types';
import { computeMetricsFromSimilarityWindow } from './similarity-metrics.utils';

const FT_SEARCH_LIMIT = 1000;
const TUNING_HISTORY_KEY_SUFFIX = ':__tuning_history';
const TUNING_HISTORY_MAX_ENTRIES = 10;

export interface ApplyOutcome {
  actualAffected?: number;
  durationMs: number;
  details: Record<string, unknown>;
}

@Injectable()
export class CacheApplyDispatcher {
  private readonly logger = new Logger(CacheApplyDispatcher.name);

  constructor(
    private readonly keys: AiKeyRouter,
    private readonly resolver: CacheResolverService,
  ) {}

  async dispatch(proposal: StoredCacheProposal): Promise<ApplyOutcome> {
    // Read from the registry again: the kept entry can be the cache as it was.
    const cache = await this.resolver.resolveCacheByName(
      proposal.connection_id,
      proposal.cache_name,
      true,
    );
    if (cache === null) {
      throw new ApplyFailedError(
        proposal.id,
        `Cache '${proposal.cache_name}' is not registered in discovery markers`,
        { reason: 'cache_not_found' },
      );
    }
    if (cache.type !== proposal.cache_type) {
      throw new ApplyFailedError(
        proposal.id,
        `Cache type changed since proposal creation (was ${proposal.cache_type}, is ${cache.type})`,
        { reason: 'cache_type_mismatch' },
      );
    }
    const proposedPrefix = proposal.proposal_payload.cache_prefix;
    if (proposedPrefix !== undefined && proposedPrefix !== cache.prefix) {
      throw new ApplyFailedError(
        proposal.id,
        `Cache '${proposal.cache_name}' now has the key prefix '${cache.prefix}', not '${proposedPrefix}' as when this was proposed. Nothing was changed: make a new proposal.`,
        { reason: 'cache_prefix_changed' },
      );
    }

    // On a cluster each write goes to the primary that owns its key.
    const client = this.keys.writerFor(proposal.connection_id);
    const startedAt = Date.now();

    if (proposal.cache_type === SEMANTIC_CACHE && proposal.proposal_type === 'threshold_adjust') {
      const out = await this.applySemanticThresholdAdjust(
        client,
        cache,
        proposal.proposal_payload,
        proposal.id,
      );
      return { ...out, durationMs: Date.now() - startedAt };
    }

    if (proposal.cache_type === AGENT_CACHE && proposal.proposal_type === 'tool_ttl_adjust') {
      const out = await this.applyAgentToolTtlAdjust(
        client,
        cache,
        proposal.proposal_payload,
        proposal.id,
      );
      return { ...out, durationMs: Date.now() - startedAt };
    }

    if (proposal.cache_type === SEMANTIC_CACHE && proposal.proposal_type === 'invalidate') {
      const out = await this.applySemanticInvalidate(
        client,
        cache,
        proposal.proposal_payload,
        proposal.id,
        proposal.connection_id,
      );
      return { ...out, durationMs: Date.now() - startedAt };
    }

    if (proposal.cache_type === AGENT_CACHE && proposal.proposal_type === 'invalidate') {
      const out = await this.applyAgentInvalidate(
        client,
        cache,
        proposal.proposal_payload,
        proposal.id,
        proposal.connection_id,
      );
      return { ...out, durationMs: Date.now() - startedAt };
    }

    const exhaustive: { id: string; cache_type: string; proposal_type: string } = proposal;
    throw new ApplyFailedError(
      exhaustive.id,
      `Unsupported (cache_type, proposal_type) combination: ${exhaustive.cache_type}/${exhaustive.proposal_type}`,
      {
        reason: 'unsupported_combination',
        cacheType: exhaustive.cache_type,
        proposalType: exhaustive.proposal_type,
      },
    );
  }

  private async applySemanticThresholdAdjust(
    client: AiKeyWriter,
    cache: ResolvedCache,
    payload: SemanticThresholdAdjustPayload,
    proposalId: string,
  ): Promise<Omit<ApplyOutcome, 'durationMs'>> {
    if (!cache.capabilities.includes('threshold_adjust')) {
      throw new ApplyFailedError(
        proposalId,
        `Cache '${cache.name}' does not advertise 'threshold_adjust' capability — it cannot read runtime threshold overrides`,
        { reason: 'capability_missing', cacheName: cache.name },
      );
    }
    const configKey = `${cache.prefix}:__config`;
    const field = payload.category === null
      ? 'threshold'
      : `threshold:${payload.category}`;
    try {
      await client.hset(configKey, field, String(payload.new_threshold));
    } catch (err) {
      throw new ApplyFailedError(proposalId, `HSET ${configKey} failed`, {
        reason: 'valkey_command_failed',
        cacheName: cache.name,
        underlying: err instanceof Error ? err.message : String(err),
      });
    }

    // Record the adjustment in tuning history for outcome tracking + velocity dampening.
    const direction = payload.new_threshold < payload.current_threshold ? 'tighten' : 'loosen';
    const historyKey = `${cache.prefix}${TUNING_HISTORY_KEY_SUFFIX}`;
    const snapshot = await this.computeMetricsSnapshot(client, cache.prefix, payload.current_threshold);
    const entry = JSON.stringify({
      d: direction,
      from: payload.current_threshold,
      to: payload.new_threshold,
      ts: Date.now(),
      signal: snapshot?.signal,
      metrics: snapshot?.metrics,
    });
    try {
      await client.lpush(historyKey, entry);
      await client.ltrim(historyKey, 0, TUNING_HISTORY_MAX_ENTRIES - 1);
    } catch (err) {
      // Non-fatal: dampening degrades gracefully without history.
      this.logger.warn(`Failed to write tuning history: ${err instanceof Error ? err.message : String(err)}`);
    }

    return {
      details: {
        previous_value: payload.current_threshold,
        new_value: payload.new_threshold,
        category: payload.category,
        config_key: configKey,
        field,
      },
    };
  }

  /**
   * Compute a metrics snapshot from the current similarity window.
   * Used for outcome tracking: stored in the tuning history so the
   * recommendation engine can compare "before" vs "after" on the next cycle.
   */
  private async computeMetricsSnapshot(
    client: AiKeyWriter,
    prefix: string,
    threshold: number,
  ): Promise<{ signal: string; metrics: TuningMetricsSnapshot } | null> {
    const result = await computeMetricsFromSimilarityWindow(client, prefix, threshold);
    if (!result) return null;

    const { metrics, hitCount, missCount } = result;

    // Determine dominant signal (must match the recommendation engine's guards exactly).
    const uncertainFractionOfAll = metrics.uncertain_hit_rate * metrics.hit_rate;
    let signal = 'optimal';
    if (metrics.uncertain_hit_rate > 0.2 && uncertainFractionOfAll > 0.15) signal = 'uncertain_hits';
    else if (metrics.distant_hit_rate > 0.25 && hitCount >= 20 && metrics.hit_rate > 0.8) signal = 'distant_hits';
    else if (metrics.near_miss_rate > 0.25) signal = 'near_misses';
    else if (metrics.hit_rate < 0.05 && missCount >= 20) signal = 'low_hit_rate';

    return { signal, metrics };
  }

  private async applyAgentToolTtlAdjust(
    client: AiKeyWriter,
    cache: ResolvedCache,
    payload: AgentToolTtlAdjustPayload,
    proposalId: string,
  ): Promise<Omit<ApplyOutcome, 'durationMs'>> {
    const policiesKey = `${cache.prefix}:__tool_policies`;
    const policy = JSON.stringify({ ttl: payload.new_ttl_seconds });
    try {
      await client.hset(policiesKey, payload.tool_name, policy);
    } catch (err) {
      throw new ApplyFailedError(proposalId, `HSET ${policiesKey} failed`, {
        reason: 'valkey_command_failed',
        cacheName: cache.name,
        underlying: err instanceof Error ? err.message : String(err),
      });
    }
    return {
      details: {
        previous_value: payload.current_ttl_seconds,
        new_value: payload.new_ttl_seconds,
        tool_name: payload.tool_name,
        policies_key: policiesKey,
      },
    };
  }

  private async applySemanticInvalidate(
    client: AiKeyWriter,
    cache: ResolvedCache,
    payload: SemanticInvalidatePayload,
    proposalId: string,
    connectionId: string,
  ): Promise<Omit<ApplyOutcome, 'durationMs'>> {
    const indexName = `${cache.prefix}:idx`;
    // The entries are on every primary of a cluster: none is deleted unless
    // each answers and the search finds the entries of all of them.
    try {
      await this.keys.assertPrimariesAnswer(connectionId);
      await this.keys.assertSearchCoversCluster(connectionId, indexName);
    } catch (err) {
      throw new ApplyFailedError(proposalId, `Invalidate of ${cache.name} cannot cover the cluster: ${reasonOf(err)}`, {
        reason: 'cluster_not_covered',
        cacheName: cache.name,
        underlying: err instanceof Error ? err.message : String(err),
      });
    }
    let raw: unknown;
    try {
      raw = await client.call(
        'FT.SEARCH',
        indexName,
        payload.filter_expression,
        'RETURN',
        '0',
        'LIMIT',
        '0',
        String(FT_SEARCH_LIMIT),
        'DIALECT',
        '2',
      );
    } catch (err) {
      throw new ApplyFailedError(proposalId, `FT.SEARCH ${indexName} failed`, {
        reason: 'valkey_command_failed',
        cacheName: cache.name,
        underlying: err instanceof Error ? err.message : String(err),
      });
    }
    const keys = parseFtSearchKeys(raw);
    if (keys.length === 0) {
      return {
        actualAffected: 0,
        details: {
          filter_expression: payload.filter_expression,
          truncated: false,
        },
      };
    }
    // The reply starts with the number of entries that match, past the limit too.
    const total = Array.isArray(raw) ? raw[0] : undefined;
    const truncated =
      typeof total === 'number' && Number.isFinite(total)
        ? total > keys.length
        : keys.length === FT_SEARCH_LIMIT;
    let deleted: number;
    try {
      deleted = await client.del(...keys);
    } catch (err) {
      throw new ApplyFailedError(proposalId, `DEL failed during invalidate`, {
        reason: 'valkey_command_failed',
        cacheName: cache.name,
        underlying: err instanceof Error ? err.message : String(err),
      });
    }
    return {
      actualAffected: deleted,
      details: {
        filter_expression: payload.filter_expression,
        truncated,
        ...(truncated
          ? {
              warning: `Cleared ${countOf(deleted)} entries. More remain: propose another clear to remove them.`,
            }
          : {}),
      },
    };
  }

  private async applyAgentInvalidate(
    client: AiKeyWriter,
    cache: ResolvedCache,
    payload: AgentInvalidatePayload,
    proposalId: string,
    connectionId: string,
  ): Promise<Omit<ApplyOutcome, 'durationMs'>> {
    // The keys are on every primary of a cluster, and SCAN lists one node's:
    // each is scanned, and none unless all of them answer.
    let primaries: PrimaryCommands[];
    let slotsBefore: SlotOwnership;
    try {
      primaries = await this.keys.assertPrimariesAnswer(connectionId);
      slotsBefore = await this.keys.slotOwnership(connectionId, primaries);
    } catch (err) {
      throw new ApplyFailedError(proposalId, `Invalidate of ${cache.name} cannot cover the cluster: ${reasonOf(err)}`, {
        reason: 'cluster_not_covered',
        cacheName: cache.name,
        underlying: err instanceof Error ? err.message : String(err),
      });
    }
    const scanAndDelete = async (pattern: string): Promise<number> => {
      try {
        return await scanAndDeleteOn(primaries, client, pattern);
      } catch (err) {
        throw new ApplyFailedError(proposalId, `SCAN and DEL failed during invalidate: ${reasonOf(err)}`, {
          reason: 'valkey_command_failed',
          cacheName: cache.name,
          underlying: err instanceof Error ? err.message : String(err),
        });
      }
    };
    let pattern: string;
    let details: Record<string, unknown>;
    if (payload.filter_kind === 'tool') {
      pattern = `${escapeGlob(cache.prefix)}:tool:${escapeGlob(payload.filter_value)}:*`;
      details = { filter_kind: 'tool', tool_name: payload.filter_value };
    } else if (payload.filter_kind === 'key_prefix') {
      pattern = `${escapeGlob(cache.prefix)}:${escapeGlob(payload.filter_value)}*`;
      details = { filter_kind: 'key_prefix', prefix: payload.filter_value };
    } else if (payload.filter_kind === 'session') {
      pattern = `${escapeGlob(cache.prefix)}:session:${escapeGlob(payload.filter_value)}:*`;
      details = { filter_kind: 'session', session_id: payload.filter_value };
    } else {
      throw new ApplyFailedError(
        proposalId,
        `Unknown agent_cache invalidate filter_kind: ${(payload as { filter_kind: string }).filter_kind}`,
      );
    }
    const deleted = await scanAndDelete(pattern);
    // A key whose slot moved to a primary that was already scanned is still there.
    if (await this.slotsMoved(connectionId, primaries, slotsBefore)) {
      details = {
        ...details,
        possibly_incomplete: true,
        warning: `Cleared ${countOf(deleted)} keys. Slots moved between primaries during the clear, or could not be read after it, so some keys may remain: propose another clear to remove them.`,
      };
    }
    return { actualAffected: deleted, details };
  }

  private async slotsMoved(
    connectionId: string,
    primaries: PrimaryCommands[],
    before: SlotOwnership,
  ): Promise<boolean> {
    if (before === null) {
      return false;
    }
    try {
      const after = await this.keys.slotOwnership(connectionId, primaries);
      return before.moving || after === null || after.moving || after.owners !== before.owners;
    } catch {
      return true;
    }
  }
}

type SlotOwnership = Awaited<ReturnType<AiKeyRouter['slotOwnership']>>;

const countOf = (n: number) => n.toLocaleString('en-US');

// In the message too: it is all the approver sees on the card and in the MCP tool.
function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseFtSearchKeys(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const keys: string[] = [];
  for (let i = 1; i < raw.length; i += 1) {
    const key = raw[i];
    if (typeof key === 'string') {
      keys.push(key);
    }
  }
  return keys;
}

// SCAN on every primary, each listing the keys in its own slots, and DEL of
// what matches. A failure part-way says how many keys were already deleted.
async function scanAndDeleteOn(
  primaries: PrimaryCommands[],
  client: AiKeyWriter,
  pattern: string,
): Promise<number> {
  let deleted = 0;
  try {
    for (const primary of primaries) {
      let cursor = '0';
      do {
        const [next, keys] = (await primary.call(
          'SCAN',
          cursor,
          'MATCH',
          pattern,
          'COUNT',
          500,
        )) as [string, string[]];
        cursor = next;
        if (keys.length > 0) {
          const removed = await client.del(...keys);
          deleted += removed;
        }
      } while (cursor !== '0');
    }
  } catch (err) {
    throw new Error(
      `${err instanceof Error ? err.message : err} (${deleted} keys deleted before it)`,
    );
  }
  return deleted;
}
