import {
  ACTION_APPROVED_TTL_MS,
  ACTION_PROPOSAL_TTL_MS,
  defaultPlacementSettings,
  Feature,
  OUTCOME_SOURCE_CAP,
  type Action,
  type ActionListParams,
  PROPOSAL_DEFAULT_EXPIRY_MS,
  type PlacementAction,
  type PlacementActionListParams,
  type StoredCacheProposal,
} from '@betterdb/shared';
import type {
  StoragePort,
  StoredBulkDeleteAudit,
} from '@app/common/interfaces/storage-port.interface';
import type { ConnectionRegistry } from '@app/connections/connection-registry.service';
import { PlacementOutcomeSource } from '../sources/placement-outcome.source';
import { CacheProposalOutcomeSource } from '../sources/cache-proposal-outcome.source';
import { BulkDeleteOutcomeSource } from '../sources/bulk-delete-outcome.source';
import { ActionOutcomeSource } from '../sources/action-outcome.source';
import { OutcomesModule } from '../outcomes.module';

const NOW = Date.UTC(2026, 11, 1, 12, 0);
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

function action(id: string, overrides: Partial<PlacementAction> = {}): PlacementAction {
  return {
    id,
    connectionId: 'c1',
    clusterNodes: [],
    kind: 'spread',
    state: 'succeeded',
    modeAtCreation: 'approve',
    plan: null,
    settingsSnapshot: defaultPlacementSettings(),
    policyVersion: 1,
    gateDecisions: [],
    approvedBy: null,
    proposedBy: null,
    loadBefore: null,
    loadProjected: null,
    loadMeasured: null,
    verdict: null,
    sourceShardId: 'shard',
    rollbackOf: null,
    rolledBackBy: null,
    createdAt: NOW - HOUR,
    approvedAt: null,
    startedAt: NOW - HOUR,
    endedAt: null,
    verifiedAt: null,
    anomalyEventIds: [],
    message: null,
    ...overrides,
  };
}

function placementStorage(actions: PlacementAction[], pageSize = 2) {
  const listPlacementActions = jest.fn(
    async (_connectionId: string, params: PlacementActionListParams) => {
      const start = params.cursor ? Number(params.cursor) : 0;
      const items = actions.slice(start, start + pageSize);
      const next = start + pageSize;
      return { items, nextCursor: next < actions.length ? String(next) : null };
    },
  );
  return { listPlacementActions };
}

describe('PlacementOutcomeSource', () => {
  it('reads a day before the window and two days after it, started actions only', async () => {
    const storage = placementStorage([]);
    const source = new PlacementOutcomeSource(storage as unknown as StoragePort);
    await source.read('c1', NOW - DAY * 3, NOW);
    expect(storage.listPlacementActions).toHaveBeenCalledWith('c1', {
      startedOnly: true,
      from: NOW - DAY * 4,
      to: NOW + DAY * 2,
      cursor: undefined,
      limit: 200,
    });
  });

  it('follows every page, keeps actions started in the window and applies rollbacks', async () => {
    const storage = placementStorage([
      action('r1', { kind: 'rollback', rollbackOf: 'a2', state: 'rolled_back', createdAt: NOW }),
      action('late', { startedAt: NOW + HOUR }),
      action('a1', { startedAt: NOW - HOUR }),
      action('a2', { startedAt: NOW - 2 * HOUR, rolledBackBy: 'r1' }),
      action('early', { createdAt: NOW - 30 * HOUR, startedAt: NOW - 23 * HOUR }),
      action('before', { startedAt: NOW - 25 * HOUR }),
    ]);
    const source = new PlacementOutcomeSource(storage as unknown as StoragePort);

    const read = await source.read('c1', NOW - DAY, NOW);

    expect(storage.listPlacementActions).toHaveBeenCalledTimes(3);
    expect(read.truncated).toBe(false);
    expect(read.records.map((each) => [each.sourceId, each.verdict])).toEqual([
      ['a1', 'not_measured'],
      ['a2', 'reverted'],
      ['early', 'not_measured'],
    ]);
  });

  it('reads the actions of a cluster member from its seed', async () => {
    const storage = placementStorage([]);
    const registry = {
      getConfig: jest.fn(() => ({ membership: { seedId: 'seed' } })),
    };
    const source = new PlacementOutcomeSource(
      storage as unknown as StoragePort,
      registry as unknown as ConnectionRegistry,
    );
    await source.read('member', NOW - DAY, NOW);
    expect(registry.getConfig).toHaveBeenCalledWith('member');
    expect(storage.listPlacementActions.mock.calls[0][0]).toBe('seed');
  });

  it('reads a seed or unknown connection by its own id', async () => {
    const storage = placementStorage([]);
    const registry = { getConfig: jest.fn(() => null) };
    const source = new PlacementOutcomeSource(
      storage as unknown as StoragePort,
      registry as unknown as ConnectionRegistry,
    );
    await source.read('c1', NOW - DAY, NOW);
    expect(storage.listPlacementActions.mock.calls[0][0]).toBe('c1');
  });

  it('stops at the cap and says it was truncated', async () => {
    const actions = Array.from({ length: OUTCOME_SOURCE_CAP + 5 }, (_, index) =>
      action(`a${index}`, { startedAt: NOW - index }),
    );
    const storage = placementStorage(actions, 200);
    const source = new PlacementOutcomeSource(storage as unknown as StoragePort);

    const read = await source.read('c1', NOW - DAY, NOW);

    expect(read.records).toHaveLength(OUTCOME_SOURCE_CAP);
    expect(read.truncated).toBe(true);
  });
});

function proposal(id: string, proposedAt: number, appliedAt: number | null): StoredCacheProposal {
  return {
    id,
    connection_id: 'c1',
    cache_name: 'faq',
    reasoning: null,
    status: 'applied',
    proposed_by: null,
    proposed_at: proposedAt,
    reviewed_by: null,
    reviewed_at: appliedAt,
    applied_at: appliedAt,
    applied_result: { success: true },
    expires_at: proposedAt + PROPOSAL_DEFAULT_EXPIRY_MS,
    cache_type: 'agent_cache',
    proposal_type: 'invalidate',
    proposal_payload: { filter_kind: 'tool', filter_value: 'search', estimated_affected: 1 },
  } as StoredCacheProposal;
}

describe('CacheProposalOutcomeSource', () => {
  it('reads applied and failed proposals and keeps those applied in the window', async () => {
    const listCacheProposals = jest.fn(async () => [
      proposal('late', NOW, NOW + 1),
      proposal('in', NOW - 2 * HOUR, NOW - HOUR),
      proposal('out', NOW - 3 * DAY, NOW - 3 * DAY),
    ]);
    const source = new CacheProposalOutcomeSource({ listCacheProposals } as unknown as StoragePort);

    const read = await source.read('c1', NOW - DAY, NOW, NOW);

    expect(listCacheProposals).toHaveBeenCalledWith({
      connection_id: 'c1',
      status: ['applied', 'failed'],
      limit: 1000,
      offset: 0,
    });
    expect(read).toMatchObject({ truncated: false });
    expect(read.records.map((each) => each.sourceId)).toEqual(['in']);
  });

  it('reads further pages until it is past the window', async () => {
    const full = (start: number, proposedAt: number) =>
      Array.from({ length: 1000 }, (_, index) =>
        proposal(`p${start + index}`, proposedAt, proposedAt + 1),
      );
    const listCacheProposals = jest
      .fn()
      .mockResolvedValueOnce(full(0, NOW - HOUR))
      .mockResolvedValueOnce(full(1000, NOW - DAY - PROPOSAL_DEFAULT_EXPIRY_MS - 1));
    const source = new CacheProposalOutcomeSource({ listCacheProposals } as unknown as StoragePort);

    const read = await source.read('c1', NOW - DAY, NOW, NOW);

    expect(listCacheProposals).toHaveBeenCalledTimes(2);
    expect(listCacheProposals).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 1000 }));
    expect(read.records).toHaveLength(1000);
    expect(read.truncated).toBe(false);
  });

  it('stops at the cap and says it was truncated', async () => {
    const page = () =>
      Array.from({ length: 1000 }, (_, index) => proposal(`p${index}`, NOW - HOUR, NOW - HOUR));
    const listCacheProposals = jest.fn(async () => page());
    const source = new CacheProposalOutcomeSource({ listCacheProposals } as unknown as StoragePort);

    const read = await source.read('c1', NOW - DAY, NOW, NOW);

    expect(listCacheProposals).toHaveBeenCalledTimes(2);
    expect(read.records).toHaveLength(OUTCOME_SOURCE_CAP);
    expect(read.truncated).toBe(true);
  });
});

describe('BulkDeleteOutcomeSource', () => {
  const audit = (id: string): StoredBulkDeleteAudit => ({
    id,
    connectionId: 'c1',
    timestamp: NOW - HOUR,
    completedAt: NOW,
    status: 'completed',
    match: '*',
    type: null,
    scope: 'node',
    matched: 1,
    deleted: 1,
    batches: 1,
    nodes: 1,
    truncated: false,
    skippedNodes: [],
    error: null,
    sourceHost: null,
    sourcePort: null,
  });

  it('reads the window with one more row than the cap', async () => {
    const getBulkDeleteAudits = jest.fn(async () => [audit('b1')]);
    const source = new BulkDeleteOutcomeSource({ getBulkDeleteAudits } as unknown as StoragePort);

    const read = await source.read('c1', NOW - DAY, NOW);

    expect(getBulkDeleteAudits).toHaveBeenCalledWith({
      connectionId: 'c1',
      startTime: NOW - DAY,
      endTime: NOW,
      limit: OUTCOME_SOURCE_CAP + 1,
    });
    expect(read).toMatchObject({ truncated: false });
    expect(read.records.map((each) => each.sourceId)).toEqual(['b1']);
  });

  it('says it was truncated when more rows than the cap came back', async () => {
    const getBulkDeleteAudits = jest.fn(async () =>
      Array.from({ length: OUTCOME_SOURCE_CAP + 1 }, (_, index) => audit(`b${index}`)),
    );
    const source = new BulkDeleteOutcomeSource({ getBulkDeleteAudits } as unknown as StoragePort);

    const read = await source.read('c1', NOW - DAY, NOW);

    expect(read.records).toHaveLength(OUTCOME_SOURCE_CAP);
    expect(read.truncated).toBe(true);
  });
});

function genericAction(id: string, overrides: Partial<Action> = {}): Action {
  return {
    id,
    connectionId: 'seed',
    kind: 'config_set',
    state: 'succeeded',
    modeAtCreation: 'approve',
    findingKey: `drift:loglevel:${id}`,
    title: `Set loglevel to notice (${id})`,
    reason: 'Because.',
    nodeIds: ['n1'],
    commands: [],
    payload: {
      source: 'drift',
      parameter: 'loglevel',
      target: 'notice',
      persist: false,
      nodes: [],
    },
    gateDecisions: [],
    proposedBy: 'system',
    approvedBy: null,
    rejectedReason: null,
    result: { nodes: [], verified: true, warnings: [] },
    revertOf: null,
    revertedBy: null,
    createdAt: NOW - 2 * HOUR,
    approvedAt: NOW - 2 * HOUR,
    startedAt: NOW - HOUR,
    endedAt: NOW - HOUR,
    expiresAt: NOW + DAY,
    message: null,
    ...overrides,
  };
}

function actionStorage(actions: Action[], pageSize = 2) {
  const listActions = jest.fn(async (_connectionId: string, params: ActionListParams) => {
    const start = params.cursor ? Number(params.cursor) : 0;
    const items = actions.slice(start, start + pageSize);
    const next = start + pageSize;
    return { items, nextCursor: next < actions.length ? String(next) : null };
  });
  return { listActions };
}

describe('ActionOutcomeSource', () => {
  it('reads from the earliest an action started in the window could have been proposed', async () => {
    const storage = actionStorage([]);
    const source = new ActionOutcomeSource(storage as unknown as StoragePort);
    await source.read('seed', NOW - DAY, NOW);
    expect(storage.listActions).toHaveBeenCalledWith('seed', {
      createdFrom: NOW - DAY - ACTION_PROPOSAL_TTL_MS - ACTION_APPROVED_TTL_MS,
      cursor: undefined,
      limit: 200,
    });
  });

  it('follows every page, keeps actions started in the window and leaves out reverts', async () => {
    const storage = actionStorage([
      genericAction('late', { startedAt: NOW + HOUR }),
      genericAction('a1', { revertedBy: 'r1' }),
      genericAction('r1', { revertOf: 'a1' }),
      genericAction('never', { state: 'rejected', startedAt: null }),
      genericAction('before', { startedAt: NOW - 2 * DAY }),
      genericAction('a2', { state: 'running', endedAt: null }),
    ]);
    const source = new ActionOutcomeSource(storage as unknown as StoragePort);

    const read = await source.read('seed', NOW - DAY, NOW);

    expect(storage.listActions).toHaveBeenCalledTimes(3);
    expect(read.truncated).toBe(false);
    expect(read.records.map((each) => [each.sourceId, each.verdict])).toEqual([
      ['a1', 'reverted'],
      ['a2', 'pending'],
    ]);
  });

  it('reads the actions of a cluster member from its seed', async () => {
    const storage = actionStorage([]);
    const registry = { getConfig: jest.fn(() => ({ membership: { seedId: 'seed' } })) };
    const source = new ActionOutcomeSource(
      storage as unknown as StoragePort,
      registry as unknown as ConnectionRegistry,
    );
    expect(source.storedUnder('member')).toBe('seed');
    await source.read('member', NOW - DAY, NOW);
    expect(storage.listActions.mock.calls[0][0]).toBe('seed');
  });

  it('stops at the cap and says it was truncated', async () => {
    const actions = Array.from({ length: OUTCOME_SOURCE_CAP + 5 }, (_, index) =>
      genericAction(`a${index}`, { startedAt: NOW - index }),
    );
    const source = new ActionOutcomeSource(actionStorage(actions, 200) as unknown as StoragePort);

    const read = await source.read('seed', NOW - DAY, NOW);

    expect(read.records).toHaveLength(OUTCOME_SOURCE_CAP);
    expect(read.truncated).toBe(true);
  });

  it('is a source of the outcomes module, under the anomaly detection feature', () => {
    const providers = Reflect.getMetadata('providers', OutcomesModule) as unknown[];
    expect(providers).toContain(ActionOutcomeSource);
    const source = new ActionOutcomeSource(actionStorage([]) as unknown as StoragePort);
    expect([source.source, source.feature]).toEqual(['action', Feature.ANOMALY_DETECTION]);
  });
});
