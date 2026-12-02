import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setCurrentConnectionId } from './client';
import { placementApi } from './placement';

describe('placementApi', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(
      new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    setCurrentConnectionId('selected');
  });

  afterEach(() => {
    setCurrentConnectionId(null);
    vi.unstubAllGlobals();
  });

  it('reads the cluster nodes of the connection it was given', async () => {
    await placementApi.clusterNodes('card');

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain('/metrics/cluster/nodes/discover');
    expect(new Headers(init.headers).get('x-connection-id')).toBe('card');
  });
});
