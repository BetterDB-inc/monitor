import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setCurrentConnectionId } from './client';
import { getOutcomeSummary, listOutcomes } from './outcomes';

describe('outcomes api', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(
      new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    setCurrentConnectionId('selected');
  });

  afterEach(() => {
    setCurrentConnectionId(null);
    vi.unstubAllGlobals();
  });

  it('lists outcomes with no query when no filter is given', async () => {
    await listOutcomes('c1');
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/outcomes$/);
    expect(new Headers(init.headers).get('x-connection-id')).toBe('c1');
  });

  it('puts every filter in the query', async () => {
    await listOutcomes('c1', {
      from: 10,
      to: 20,
      kinds: ['slot_move', 'bulk_delete'],
      verdicts: ['improved', 'worse'],
      cursor: 'abc',
      limit: 25,
    });
    const url = new URL(String(fetchMock.mock.calls[0][0]), 'http://localhost');
    expect(url.pathname).toMatch(/\/outcomes$/);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      from: '10',
      to: '20',
      kind: 'slot_move,bulk_delete',
      verdict: 'improved,worse',
      cursor: 'abc',
      limit: '25',
    });
  });

  it('leaves out empty filter lists', async () => {
    await listOutcomes('c1', { kinds: [], verdicts: [] });
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/\/outcomes$/);
  });

  it('reads the summary with its window and scope', async () => {
    await getOutcomeSummary('c1', { from: 1, to: 2, scope: 'all' });
    const [rawUrl, init] = fetchMock.mock.calls[0];
    const url = new URL(String(rawUrl), 'http://localhost');
    expect(url.pathname).toMatch(/\/outcomes\/summary$/);
    expect(Object.fromEntries(url.searchParams)).toEqual({ from: '1', to: '2', scope: 'all' });
    expect(new Headers(init.headers).get('x-connection-id')).toBe('c1');
  });
});
