import {
  Feature,
  OUTCOME_DEFAULT_WINDOW_MS,
  OUTCOME_MAX_WINDOW_MS,
  type OutcomeActionKind,
  type OutcomeRecord,
  type OutcomeSourceKind,
  type OutcomeVerdict,
} from '@betterdb/shared';
import type { StoragePort } from '@app/common/interfaces/storage-port.interface';
import type { LicenseService } from '@proprietary/licenses';
import { OutcomeParamsError } from '../outcome-cursor';
import type { OutcomeSource, OutcomeSourceRead } from '../outcome-source';
import { OutcomesService } from '../outcomes.service';

const NOW = Date.UTC(2026, 11, 1, 12, 0);
const HOUR = 60 * 60_000;

function record(
  source: OutcomeSourceKind,
  sourceId: string,
  startedAt: number,
  kind: OutcomeActionKind = 'slot_move',
  verdict: OutcomeVerdict = 'improved',
  connectionId = 'c1',
): OutcomeRecord {
  return {
    id: `${source}:${sourceId}`,
    source,
    sourceId,
    connectionId,
    kind,
    title: sourceId,
    detail: null,
    trigger: 'approved',
    actor: null,
    startedAt,
    endedAt: null,
    verifiedAt: null,
    verdict,
    metric: null,
    revertedBySourceId: null,
    link: '/',
  };
}

class FakeSource implements OutcomeSource {
  readonly read = jest.fn(
    async (connectionId: string): Promise<OutcomeSourceRead> => ({
      records: this.records.filter((each) => each.connectionId === connectionId),
      truncated: this.truncated,
    }),
  );

  constructor(
    readonly source: OutcomeSourceKind,
    readonly feature: Feature,
    public records: OutcomeRecord[] = [],
    public truncated = false,
  ) {}
}

function setup(options: { features?: Feature[]; connections?: string[] } = {}) {
  const placement = new FakeSource('placement', Feature.ANOMALY_DETECTION);
  const cache = new FakeSource('cache_proposal', Feature.CACHE_INTELLIGENCE);
  const bulk = new FakeSource('bulk_delete', Feature.BULK_DELETE);
  const features = new Set(
    options.features ?? [Feature.ANOMALY_DETECTION, Feature.CACHE_INTELLIGENCE, Feature.BULK_DELETE],
  );
  const license = {
    hasFeature: jest.fn((feature: Feature) => features.has(feature)),
    ensureValidated: jest.fn(async () => undefined),
  };
  const storage = {
    getConnections: jest.fn(async () =>
      (options.connections ?? ['c1']).map((id) => ({ id, name: id })),
    ),
  };
  const service = new OutcomesService(
    [placement, cache, bulk],
    storage as unknown as StoragePort,
    license as unknown as LicenseService,
  );
  return { service, placement, cache, bulk, storage, license, features };
}

describe('OutcomesService.list', () => {
  it('merges the sources newest first, by id on equal times', async () => {
    const { service, placement, cache, bulk } = setup();
    placement.records = [record('placement', 'p1', NOW - HOUR), record('placement', 'p2', NOW - 3 * HOUR)];
    cache.records = [record('cache_proposal', 'c1', NOW - HOUR, 'cache_invalidate')];
    bulk.records = [record('bulk_delete', 'b1', NOW - 2 * HOUR, 'bulk_delete')];

    const page = await service.list('c1', {}, NOW);

    expect(page.items.map((each) => each.id)).toEqual([
      'cache_proposal:c1',
      'placement:p1',
      'bulk_delete:b1',
      'placement:p2',
    ]);
    expect(page).toMatchObject({ from: NOW - OUTCOME_DEFAULT_WINDOW_MS, to: NOW, nextCursor: null });
  });

  it('passes the window and the time to each source', async () => {
    const { service, placement } = setup();
    await service.list('c1', { from: NOW - HOUR, to: NOW - 1 }, NOW);
    expect(placement.read).toHaveBeenCalledWith('c1', NOW - HOUR, NOW - 1, NOW);
  });

  it('keeps records on both window boundaries and drops those outside', async () => {
    const { service, placement } = setup();
    placement.records = [
      record('placement', 'after', NOW - HOUR + 1),
      record('placement', 'to', NOW - HOUR),
      record('placement', 'from', NOW - 2 * HOUR),
      record('placement', 'before', NOW - 2 * HOUR - 1),
    ];
    const page = await service.list('c1', { from: NOW - 2 * HOUR, to: NOW - HOUR }, NOW);
    expect(page.items.map((each) => each.sourceId)).toEqual(['to', 'from']);
  });

  it('filters by kind and verdict', async () => {
    const { service, placement, cache, bulk } = setup();
    placement.records = [
      record('placement', 'p1', NOW - 1, 'slot_move', 'improved'),
      record('placement', 'p2', NOW - 2, 'slot_move', 'worse'),
    ];
    cache.records = [record('cache_proposal', 'c1', NOW - 3, 'cache_invalidate', 'not_measured')];
    bulk.records = [record('bulk_delete', 'b1', NOW - 4, 'bulk_delete', 'worse')];

    const byKind = await service.list('c1', { kinds: ['slot_move', 'bulk_delete'] }, NOW);
    expect(byKind.items.map((each) => each.sourceId)).toEqual(['p1', 'p2', 'b1']);

    const both = await service.list('c1', { kinds: ['slot_move'], verdicts: ['worse'] }, NOW);
    expect(both.items.map((each) => each.sourceId)).toEqual(['p2']);
  });

  it('pages across three pages with no gaps or repeats', async () => {
    const { service, placement, cache } = setup();
    placement.records = Array.from({ length: 4 }, (_, index) =>
      record('placement', `p${index}`, NOW - Math.floor(index / 2) * HOUR),
    );
    cache.records = Array.from({ length: 3 }, (_, index) =>
      record('cache_proposal', `c${index}`, NOW - index * HOUR, 'cache_invalidate'),
    );
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await service.list('c1', { limit: 3, cursor }, NOW);
      seen.push(...page.items.map((each) => each.id));
      cursor = page.nextCursor ?? undefined;
      pages += 1;
    } while (cursor);

    expect(pages).toBe(3);
    expect(seen).toEqual([
      'cache_proposal:c0',
      'placement:p0',
      'placement:p1',
      'cache_proposal:c1',
      'placement:p2',
      'placement:p3',
      'cache_proposal:c2',
    ]);
  });

  it('has no next cursor when the last page is exactly full', async () => {
    const { service, placement } = setup();
    placement.records = [record('placement', 'p1', NOW - 1), record('placement', 'p2', NOW - 2)];
    expect((await service.list('c1', { limit: 2 }, NOW)).nextCursor).toBeNull();
  });

  it('caps the limit', async () => {
    const { service, placement } = setup();
    placement.records = Array.from({ length: 250 }, (_, index) =>
      record('placement', `p${index}`, NOW - index),
    );
    expect((await service.list('c1', { limit: 1000 }, NOW)).items).toHaveLength(200);
    expect((await service.list('c1', {}, NOW)).items).toHaveLength(50);
  });

  it('does not read a source without its licence feature and reports it', async () => {
    const { service, placement, cache, bulk } = setup({ features: [Feature.BULK_DELETE] });
    bulk.records = [record('bulk_delete', 'b1', NOW - 1, 'bulk_delete')];

    const page = await service.list('c1', {}, NOW);

    expect(placement.read).not.toHaveBeenCalled();
    expect(cache.read).not.toHaveBeenCalled();
    expect(page.items.map((each) => each.id)).toEqual(['bulk_delete:b1']);
    expect(page.sources).toEqual([
      { source: 'placement', available: false, truncated: false, error: null },
      { source: 'cache_proposal', available: false, truncated: false, error: null },
      { source: 'bulk_delete', available: true, truncated: false, error: null },
    ]);
  });

  it('waits for the licence to be validated before it checks the sources', async () => {
    const { service, placement, license, features } = setup({ features: [] });
    license.ensureValidated.mockImplementation(async () => {
      features.add(Feature.ANOMALY_DETECTION);
    });
    placement.records = [record('placement', 'p1', NOW - 1)];

    const page = await service.list('c1', {}, NOW);

    expect(page.items.map((each) => each.id)).toEqual(['placement:p1']);
    expect(page.sources[0]).toMatchObject({ available: true });
  });

  it('reports a source that throws and answers with the others', async () => {
    const { service, placement, cache } = setup();
    placement.read.mockRejectedValueOnce(new Error('database is locked\nat line 3'));
    cache.records = [record('cache_proposal', 'c1', NOW - 1, 'cache_invalidate')];
    const warn = jest.spyOn(service['logger'], 'warn').mockImplementation(() => undefined);

    const page = await service.list('c1', {}, NOW);

    expect(page.items.map((each) => each.id)).toEqual(['cache_proposal:c1']);
    expect(page.sources[0]).toEqual({
      source: 'placement',
      available: true,
      truncated: false,
      error: 'The stored history could not be read',
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('database is locked');
  });

  it('carries the truncation flag', async () => {
    const { service, cache } = setup();
    cache.truncated = true;
    expect((await service.list('c1', {}, NOW)).sources[1]).toMatchObject({ truncated: true });
  });

  it.each([
    ['from after to', { from: NOW, to: NOW - 1 }],
    ['a window over the maximum', { from: NOW - OUTCOME_MAX_WINDOW_MS - 1, to: NOW }],
    ['a negative from', { from: -1 }],
    ['a broken cursor', { cursor: 'nope!' }],
  ])('rejects %s', async (_name, params) => {
    const { service } = setup();
    await expect(service.list('c1', params, NOW)).rejects.toThrow(OutcomeParamsError);
  });

  it('accepts a window of exactly the maximum', async () => {
    const { service } = setup();
    await expect(
      service.list('c1', { from: NOW - OUTCOME_MAX_WINDOW_MS, to: NOW }, NOW),
    ).resolves.toMatchObject({ from: NOW - OUTCOME_MAX_WINDOW_MS });
  });
});

describe('OutcomesService.summary', () => {
  it('counts the records of one connection', async () => {
    const { service, placement, bulk } = setup();
    placement.records = [
      record('placement', 'p1', NOW - 1, 'slot_move', 'improved'),
      record('placement', 'p2', NOW - 2, 'slot_move', 'worse'),
    ];
    bulk.records = [record('bulk_delete', 'b1', NOW - 3, 'bulk_delete', 'not_measured')];

    const summary = await service.summary('connection', 'c1', undefined, undefined, NOW);

    expect(summary).toMatchObject({
      scope: 'connection',
      connections: 1,
      total: 3,
      judged: 2,
      improvedShare: 0.5,
      from: NOW - OUTCOME_DEFAULT_WINDOW_MS,
      to: NOW,
    });
  });

  it('reads every connection one at a time for all connections', async () => {
    const { service, placement, cache } = setup({ connections: ['c1', 'c2', 'c3'] });
    placement.records = [
      record('placement', 'p1', NOW - 1, 'slot_move', 'improved', 'c1'),
      record('placement', 'p2', NOW - 1, 'slot_move', 'improved', 'c2'),
    ];
    cache.records = [record('cache_proposal', 'x', NOW - 1, 'cache_invalidate', 'not_measured', 'c3')];
    let reading = 0;
    let most = 0;
    placement.read.mockImplementation(async (connectionId: string) => {
      reading += 1;
      most = Math.max(most, reading);
      await new Promise((resolve) => setImmediate(resolve));
      reading -= 1;
      return {
        records: placement.records.filter((each) => each.connectionId === connectionId),
        truncated: connectionId === 'c2',
      };
    });

    const summary = await service.summary('all', null, undefined, undefined, NOW);

    expect(placement.read.mock.calls.map((call) => call[0])).toEqual(['c1', 'c2', 'c3']);
    expect(most).toBe(1);
    expect(summary).toMatchObject({ scope: 'all', connections: 3, total: 3, judged: 2 });
    expect(summary.byVerdict.improved).toBe(2);
    expect(summary.sources[0]).toMatchObject({ source: 'placement', truncated: true });
    expect(summary.sources[1]).toMatchObject({ source: 'cache_proposal', truncated: false });
  });

  it('counts a record read through two connections once', async () => {
    const { service, placement } = setup({ connections: ['seed', 'member'] });
    const move = record('placement', 'p1', NOW - 1, 'slot_move', 'improved', 'seed');
    placement.read.mockResolvedValue({ records: [move], truncated: false });

    const summary = await service.summary('all', null, undefined, undefined, NOW);

    expect(summary).toMatchObject({ connections: 2, total: 1 });
  });

  it('reads a history that several connections share once for all connections', async () => {
    const { service, placement, cache } = setup({ connections: ['seed', 'm1', 'm2'] });
    Object.assign(placement, { storedUnder: () => 'seed' });
    const move = record('placement', 'p1', NOW - 1, 'slot_move', 'improved', 'seed');
    placement.read.mockResolvedValue({ records: [move], truncated: false });

    const summary = await service.summary('all', null, undefined, undefined, NOW);

    expect(summary).toMatchObject({ connections: 3, total: 1 });
    expect(placement.read).toHaveBeenCalledTimes(1);
    expect(cache.read).toHaveBeenCalledTimes(3);
  });

  it('still reads the shared history for a single connection', async () => {
    const { service, placement } = setup();
    Object.assign(placement, { storedUnder: () => 'seed' });
    await service.summary('connection', 'c1', undefined, undefined, NOW);
    await service.summary('connection', 'c1', undefined, undefined, NOW);
    expect(placement.read).toHaveBeenCalledTimes(2);
  });

  it('counts over the registry, which has agent connections and leaves out retired members', async () => {
    const { placement, cache, bulk, storage, license } = setup({ connections: ['stored', 'retired'] });
    const registry = { list: () => [{ id: 'stored' }, { id: 'agent-1' }] };
    const service = new OutcomesService(
      [placement, cache, bulk],
      storage as unknown as StoragePort,
      license as unknown as LicenseService,
      registry as unknown as ConstructorParameters<typeof OutcomesService>[3],
    );
    bulk.records = [
      record('bulk_delete', 'b1', NOW - 1, 'bulk_delete', 'not_measured', 'agent-1'),
      record('bulk_delete', 'b2', NOW - 1, 'bulk_delete', 'not_measured', 'retired'),
    ];

    const summary = await service.summary('all', null, undefined, undefined, NOW);

    expect(summary).toMatchObject({ connections: 2, total: 1 });
    expect(bulk.read.mock.calls.map(([id]) => id)).toEqual(['stored', 'agent-1']);
    expect(storage.getConnections).not.toHaveBeenCalled();
  });

  it('reports the sources when there are no connections', async () => {
    const { service } = setup({ connections: [], features: [Feature.BULK_DELETE] });
    const summary = await service.summary('all', null, undefined, undefined, NOW);
    expect(summary).toMatchObject({ connections: 0, total: 0 });
    expect(summary.sources.map((each) => each.available)).toEqual([false, false, true]);
  });

  it('reports a source error from any connection', async () => {
    const { service, bulk } = setup({ connections: ['c1', 'c2'] });
    bulk.read.mockResolvedValueOnce({ records: [], truncated: false });
    bulk.read.mockRejectedValueOnce(new Error('boom'));
    jest.spyOn(service['logger'], 'warn').mockImplementation(() => undefined);
    const summary = await service.summary('all', null, undefined, undefined, NOW);
    expect(summary.sources[2]).toMatchObject({ error: 'The stored history could not be read' });
  });

  it('rejects a connection scope without a connection', async () => {
    const { service } = setup();
    await expect(service.summary('connection', null, undefined, undefined, NOW)).rejects.toThrow(
      OutcomeParamsError,
    );
  });
});
