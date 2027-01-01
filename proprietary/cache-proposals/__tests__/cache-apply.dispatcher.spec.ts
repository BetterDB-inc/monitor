import {
  CacheApplyDispatcher,
} from '../cache-apply.dispatcher';
import { CacheResolverService, type ResolvedCache } from '../cache-resolver.service';
import type { ConnectionRegistry } from '@app/connections/connection-registry.service';
import { AiKeyRouter } from '@app/ai-observability/ai-key-router.service';
import type { ClusterDiscoveryService } from '@app/cluster/cluster-discovery.service';
import { ApplyFailedError } from '../errors';
import type { StoredCacheProposal } from '@betterdb/shared';

class FakeClient {
  public hsets: Array<{ key: string; field: string; value: string }> = [];
  public deletes: string[] = [];

  async hset(key: string, field: string, value: string): Promise<number> {
    this.hsets.push({ key, field, value });
    return 1;
  }

  async del(...keys: string[]): Promise<number> {
    this.deletes.push(...keys);
    return keys.length;
  }

  public scanCalls: string[] = [];
  public scanResults: string[] = [];

  async scan(_cursor: string, _match: string, pattern: string, _count: string, _n: number): Promise<[string, string[]]> {
    this.scanCalls.push(pattern);
    return ['0', this.scanResults];
  }

  public ftSearchResponse: unknown = [0];
  public callArgs: Array<unknown[]> = [];

  async call(...args: unknown[]): Promise<unknown> {
    if (args[0] === 'PING') return 'PONG';
    // The raw client's SCAN, as the dispatcher sends it to each primary.
    if (args[0] === 'SCAN') {
      const [, cursor, match, pattern, count, n] = args as [string, string, string, string, string, number];
      return this.scan(cursor, match, pattern, count, n);
    }
    this.callArgs.push(args);
    return this.ftSearchResponse;
  }
}

const buildDispatcher = (cache: ResolvedCache, client: FakeClient) => {
  // Outside cluster mode: every key is on the connection's own client.
  const registry = {
    get: () => ({ getClient: () => client, getCapabilities: () => ({ clusterEnabled: false }) }),
    getDefaultId: () => 'c1',
  } as unknown as ConnectionRegistry;
  const resolver = {
    resolveCacheByName: async () => cache,
  } as unknown as CacheResolverService;
  return new CacheApplyDispatcher(
    new AiKeyRouter(registry, {} as ClusterDiscoveryService),
    resolver,
  );
};

const SEMANTIC_CACHE: ResolvedCache = {
  name: 'sc:prod',
  type: 'semantic_cache',
  prefix: 'sc:prod',
  capabilities: ['threshold_adjust'],
  protocol_version: 1,
  live: true,
};

const AGENT_CACHE: ResolvedCache = {
  name: 'ac:prod',
  type: 'agent_cache',
  prefix: 'ac:prod',
  capabilities: [],
  protocol_version: 1,
  live: true,
};

const proposal = (overrides: Partial<StoredCacheProposal>): StoredCacheProposal =>
  ({
    id: 'p1',
    connection_id: 'c1',
    cache_name: 'sc:prod',
    cache_type: 'semantic_cache',
    proposal_type: 'threshold_adjust',
    proposal_payload: { category: null, current_threshold: 0.1, new_threshold: 0.5 },
    reasoning: 'r',
    status: 'approved',
    proposed_by: 'u',
    proposed_at: 0,
    reviewed_by: null,
    reviewed_at: null,
    applied_at: null,
    applied_result: null,
    expires_at: 0,
    ...overrides,
  } as StoredCacheProposal);

describe('CacheApplyDispatcher', () => {
  it('semantic threshold_adjust writes HSET to {cache_name}:__config', async () => {
    const client = new FakeClient();
    const dispatcher = buildDispatcher(SEMANTIC_CACHE, client);
    await dispatcher.dispatch(proposal({}));
    expect(client.hsets).toEqual([
      { key: 'sc:prod:__config', field: 'threshold', value: '0.5' },
    ]);
  });

  it('semantic threshold_adjust with category writes namespaced field', async () => {
    const client = new FakeClient();
    const dispatcher = buildDispatcher(SEMANTIC_CACHE, client);
    await dispatcher.dispatch(
      proposal({
        proposal_payload: { category: 'support', current_threshold: 0.1, new_threshold: 0.7 },
      }),
    );
    expect(client.hsets[0]).toEqual({
      key: 'sc:prod:__config',
      field: 'threshold:support',
      value: '0.7',
    });
  });

  it('semantic threshold_adjust fails when capability missing', async () => {
    const client = new FakeClient();
    const dispatcher = buildDispatcher({ ...SEMANTIC_CACHE, capabilities: [] }, client);
    await expect(dispatcher.dispatch(proposal({}))).rejects.toBeInstanceOf(ApplyFailedError);
    expect(client.hsets).toEqual([]);
  });

  it('threshold_adjust capability-missing error carries proposal id, not cache name', async () => {
    const client = new FakeClient();
    const dispatcher = buildDispatcher({ ...SEMANTIC_CACHE, capabilities: [] }, client);
    const p = proposal({ id: 'prop-42' });
    await expect(dispatcher.dispatch(p)).rejects.toMatchObject({
      code: 'APPLY_FAILED',
      details: expect.objectContaining({ proposalId: 'prop-42', cacheName: 'sc:prod' }),
    });
  });

  it('agent tool_ttl_adjust writes JSON policy to {cache_name}:__tool_policies', async () => {
    const client = new FakeClient();
    const dispatcher = buildDispatcher(AGENT_CACHE, client);
    await dispatcher.dispatch(
      proposal({
        cache_name: 'ac:prod',
        cache_type: 'agent_cache',
        proposal_type: 'tool_ttl_adjust',
        proposal_payload: {
          tool_name: 'search_index',
          current_ttl_seconds: 60,
          new_ttl_seconds: 600,
        },
      }),
    );
    expect(client.hsets).toEqual([
      {
        key: 'ac:prod:__tool_policies',
        field: 'search_index',
        value: JSON.stringify({ ttl: 600 }),
      },
    ]);
  });

  it('semantic invalidate parses FT.SEARCH RETURN 0 response without skipping keys', async () => {
    const client = new FakeClient();
    client.ftSearchResponse = [3, 'sc:prod:k1', 'sc:prod:k2', 'sc:prod:k3'];
    const dispatcher = buildDispatcher(SEMANTIC_CACHE, client);
    const out = await dispatcher.dispatch(
      proposal({
        proposal_type: 'invalidate',
        proposal_payload: {
          filter_kind: 'valkey_search',
          filter_expression: '@model:{gpt}',
          estimated_affected: 10,
        },
      }),
    );
    expect(client.deletes).toEqual(['sc:prod:k1', 'sc:prod:k2', 'sc:prod:k3']);
    expect(out.actualAffected).toBe(3);
  });

  const semanticInvalidate = proposal({
    proposal_type: 'invalidate',
    proposal_payload: {
      filter_kind: 'valkey_search',
      filter_expression: '@model:{gpt}',
      estimated_affected: 10,
    },
  });
  const found = (count: number) => Array.from({ length: count }, (_, i) => `sc:prod:k${i}`);

  it('semantic invalidate of exactly the limit is not truncated', async () => {
    const client = new FakeClient();
    client.ftSearchResponse = [1000, ...found(1000)];
    const out = await buildDispatcher(SEMANTIC_CACHE, client).dispatch(semanticInvalidate);
    expect(out.actualAffected).toBe(1000);
    expect(out.details).toEqual({ filter_expression: '@model:{gpt}', truncated: false });
  });

  it('semantic invalidate says more remain when the search matched more than the limit', async () => {
    const client = new FakeClient();
    client.ftSearchResponse = [2500, ...found(1000)];
    const out = await buildDispatcher(SEMANTIC_CACHE, client).dispatch(semanticInvalidate);
    expect(out.details).toEqual({
      filter_expression: '@model:{gpt}',
      truncated: true,
      warning: 'Cleared 1,000 entries. More remain: propose another clear to remove them.',
    });
  });

  it('semantic invalidate without a usable total is truncated at the limit', async () => {
    const client = new FakeClient();
    client.ftSearchResponse = ['?', ...found(1000)];
    const out = await buildDispatcher(SEMANTIC_CACHE, client).dispatch(semanticInvalidate);
    expect(out.details).toMatchObject({ truncated: true });
  });

  it('agent invalidate by key_prefix scopes the SCAN pattern to the cache namespace', async () => {
    const client = new FakeClient();
    const dispatcher = buildDispatcher(AGENT_CACHE, client);
    await dispatcher.dispatch(
      proposal({
        cache_name: 'ac:prod',
        cache_type: 'agent_cache',
        proposal_type: 'invalidate',
        proposal_payload: {
          filter_kind: 'key_prefix',
          filter_value: 'memo:',
          estimated_affected: 5,
        },
      }),
    );
    expect(client.scanCalls).toEqual(['ac:prod:memo:*']);
  });

  it('agent invalidate by session leaves the sessions whose id starts the same', async () => {
    const client = new FakeClient();
    const dispatcher = buildDispatcher(AGENT_CACHE, client);
    await dispatcher.dispatch(
      proposal({
        cache_name: 'ac:prod',
        cache_type: 'agent_cache',
        proposal_type: 'invalidate',
        proposal_payload: {
          filter_kind: 'session',
          filter_value: 'user-1',
          estimated_affected: 5,
        },
      }),
    );
    // Not `user-1*`, which also matches user-10 and user-123.
    expect(client.scanCalls).toEqual(['ac:prod:session:user-1:*']);
  });

  it('uses cache.prefix (not cache.name) when constructing Valkey keys', async () => {
    const client = new FakeClient();
    const renamedCache: ResolvedCache = {
      ...SEMANTIC_CACHE,
      name: 'sc:prod',
      prefix: 'sc:custom-prefix',
    };
    const dispatcher = buildDispatcher(renamedCache, client);
    await dispatcher.dispatch(proposal({}));
    expect(client.hsets).toEqual([
      { key: 'sc:custom-prefix:__config', field: 'threshold', value: '0.5' },
    ]);
  });

  it('agent invalidate scans cache.prefix namespace, not cache.name', async () => {
    const client = new FakeClient();
    const renamedCache: ResolvedCache = {
      ...AGENT_CACHE,
      name: 'ac:prod',
      prefix: 'ac:custom-prefix',
    };
    const dispatcher = buildDispatcher(renamedCache, client);
    await dispatcher.dispatch(
      proposal({
        cache_name: 'ac:prod',
        cache_type: 'agent_cache',
        proposal_type: 'invalidate',
        proposal_payload: {
          filter_kind: 'tool',
          filter_value: 'search_index',
          estimated_affected: 5,
        },
      }),
    );
    expect(client.scanCalls).toEqual(['ac:custom-prefix:tool:search_index:*']);
  });

  it('refuses when the cache has another key prefix than when it was proposed', async () => {
    const client = new FakeClient();
    const dispatcher = buildDispatcher({ ...SEMANTIC_CACHE, prefix: 'sc:new' }, client);
    const failure = await dispatcher
      .dispatch(
        proposal({
          proposal_payload: {
            category: null,
            current_threshold: 0.1,
            new_threshold: 0.5,
            cache_prefix: 'sc:prod',
          },
        }),
      )
      .catch((err) => err);
    expect(failure).toBeInstanceOf(ApplyFailedError);
    expect(failure.message).toBe(
      "Cache 'sc:prod' now has the key prefix 'sc:new', not 'sc:prod' as when this was proposed. Nothing was changed: make a new proposal.",
    );
    expect(client.hsets).toEqual([]);
  });

  it('applies a proposal stored without a key prefix', async () => {
    const client = new FakeClient();
    await buildDispatcher({ ...SEMANTIC_CACHE, prefix: 'sc:new' }, client).dispatch(proposal({}));
    expect(client.hsets.map((h) => h.key)).toEqual(['sc:new:__config']);
  });

  it('reads the cache from the registry again, not from the kept entry', async () => {
    const resolveCacheByName = jest.fn(async () => SEMANTIC_CACHE);
    const registry = {
      get: () => ({ getClient: () => new FakeClient(), getCapabilities: () => ({}) }),
      getDefaultId: () => 'c1',
    } as unknown as ConnectionRegistry;
    await new CacheApplyDispatcher(new AiKeyRouter(registry, {} as ClusterDiscoveryService), {
      resolveCacheByName,
    } as unknown as CacheResolverService).dispatch(proposal({}));
    expect(resolveCacheByName).toHaveBeenCalledWith('c1', 'sc:prod', true);
  });

  it('fails when cache type changed since proposal creation', async () => {
    const client = new FakeClient();
    const dispatcher = buildDispatcher(AGENT_CACHE, client);
    await expect(
      dispatcher.dispatch(
        proposal({ cache_name: 'ac:prod', cache_type: 'semantic_cache' }),
      ),
    ).rejects.toBeInstanceOf(ApplyFailedError);
  });

  it('semantic invalidate queries {prefix}:idx — the index SemanticCache creates', async () => {
    // Regression test: the index SemanticCache creates is `${name}:idx`, not `${prefix}:__index`.
    // If this suffix is wrong, FT.SEARCH will target a non-existent index and delete nothing.
    const client = new FakeClient();
    client.ftSearchResponse = ['0'];
    const dispatcher = buildDispatcher(SEMANTIC_CACHE, client);
    await dispatcher.dispatch(
      proposal({
        proposal_type: 'invalidate',
        proposal_payload: {
          filter_kind: 'valkey_search',
          filter_expression: '@model:{gpt-4o}',
          estimated_affected: 0,
        },
      }),
    );
    // callArgs[0] = ['FT.SEARCH', indexName, filterExpression, ...]
    expect(client.callArgs[0][1]).toBe('sc:prod:idx');
  });

  it('semantic invalidate forwards filter_expression from the payload verbatim to FT.SEARCH', async () => {
    const client = new FakeClient();
    client.ftSearchResponse = ['0'];
    const dispatcher = buildDispatcher(SEMANTIC_CACHE, client);
    const filterExpression = '@category:{faq} @model:{gpt-4o}';
    await dispatcher.dispatch(
      proposal({
        proposal_type: 'invalidate',
        proposal_payload: {
          filter_kind: 'valkey_search',
          filter_expression: filterExpression,
          estimated_affected: 0,
        },
      }),
    );
    expect(client.callArgs[0][2]).toBe(filterExpression);
  });

  it('semantic invalidate with a non-default prefix queries {prefix}:idx', async () => {
    const client = new FakeClient();
    client.ftSearchResponse = ['0'];
    const customCache: ResolvedCache = { ...SEMANTIC_CACHE, prefix: 'myapp:sc' };
    const dispatcher = buildDispatcher(customCache, client);
    await dispatcher.dispatch(
      proposal({
        proposal_type: 'invalidate',
        proposal_payload: {
          filter_kind: 'valkey_search',
          filter_expression: '*',
          estimated_affected: 0,
        },
      }),
    );
    expect(client.callArgs[0][1]).toBe('myapp:sc:idx');
  });

  it('threshold_adjust writes field=threshold for null category (dispatcher→library contract)', async () => {
    // Verifies the exact field the library's refreshConfig() expects: "threshold" (no suffix).
    const client = new FakeClient();
    const dispatcher = buildDispatcher(SEMANTIC_CACHE, client);
    await dispatcher.dispatch(
      proposal({ proposal_payload: { category: null, current_threshold: 0.1, new_threshold: 0.5 } }),
    );
    expect(client.hsets[0]).toMatchObject({ field: 'threshold', value: '0.5' });
  });

  it('threshold_adjust writes field=threshold:{category} for non-null category (dispatcher→library contract)', async () => {
    // Verifies the exact field the library's refreshConfig() expects: "threshold:{category}".
    const client = new FakeClient();
    const dispatcher = buildDispatcher(SEMANTIC_CACHE, client);
    await dispatcher.dispatch(
      proposal({ proposal_payload: { category: 'faq', current_threshold: 0.1, new_threshold: 0.07 } }),
    );
    expect(client.hsets[0]).toMatchObject({ field: 'threshold:faq', value: '0.07' });
  });

  it('tool_ttl_adjust writes JSON { ttl: N } policy (dispatcher→library contract)', async () => {
    // Verifies the exact JSON format the library's refreshPolicies() expects.
    const client = new FakeClient();
    const dispatcher = buildDispatcher(AGENT_CACHE, client);
    await dispatcher.dispatch(
      proposal({
        cache_name: 'ac:prod',
        cache_type: 'agent_cache',
        proposal_type: 'tool_ttl_adjust',
        proposal_payload: { tool_name: 'search', current_ttl_seconds: 60, new_ttl_seconds: 300 },
      }),
    );
    expect(client.hsets[0]).toMatchObject({
      key: 'ac:prod:__tool_policies',
      field: 'search',
      value: JSON.stringify({ ttl: 300 }),
    });
    // Confirm the library can parse it
    expect(JSON.parse(client.hsets[0].value)).toEqual({ ttl: 300 });
  });
});
