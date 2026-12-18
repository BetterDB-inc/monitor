import { beforeEach, describe, expect, it, vi } from 'vitest';
import { actionsApi } from './actions';

function mockFetch(body: unknown = { ok: true }) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(
    async () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  );
}

const ID = 'act:0b5c1f9e-3f1a';

describe('actionsApi', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('reads the inbox with its query and the connection header', async () => {
    const fetchSpy = mockFetch({ items: [], nextCursor: null, openCount: 0 });
    await actionsApi.inbox('conn-1', {
      open: false,
      kinds: ['config_set', 'slot_move'],
      cursor: 'c',
      limit: 50,
    });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toContain(
      '/actions/inbox?open=false&kind=config_set%2Cslot_move&cursor=c&limit=50',
    );
    expect((init?.headers as Record<string, string>)['x-connection-id']).toBe('conn-1');
  });

  it('encodes the colon in action ids', async () => {
    const fetchSpy = mockFetch();
    await actionsApi.get('conn-1', ID);
    expect(String(fetchSpy.mock.calls[0][0])).toContain('/actions/act%3A0b5c1f9e-3f1a');
  });

  it('sends the persist choice on approve and the reason on reject', async () => {
    const fetchSpy = mockFetch();
    await actionsApi.approve('conn-1', ID, { persist: true });
    await actionsApi.reject('conn-1', ID, 'not now');
    await actionsApi.reject('conn-1', ID);
    const [approveUrl, approveInit] = fetchSpy.mock.calls[0];
    expect(String(approveUrl)).toContain('/actions/act%3A0b5c1f9e-3f1a/approve');
    expect(approveInit?.method).toBe('POST');
    expect(JSON.parse(approveInit?.body as string)).toEqual({ persist: true });
    expect(JSON.parse(fetchSpy.mock.calls[1][1]?.body as string)).toEqual({ reason: 'not now' });
    expect(JSON.parse(fetchSpy.mock.calls[2][1]?.body as string)).toEqual({});
  });

  it('PUTs a mode and POSTs a revert', async () => {
    const fetchSpy = mockFetch();
    await actionsApi.setMode('conn-1', 'config_set', 'approve');
    await actionsApi.revert('conn-1', ID);
    expect(String(fetchSpy.mock.calls[0][0])).toContain('/actions/kinds/config_set/mode');
    expect(fetchSpy.mock.calls[0][1]?.method).toBe('PUT');
    expect(JSON.parse(fetchSpy.mock.calls[0][1]?.body as string)).toEqual({ mode: 'approve' });
    expect(String(fetchSpy.mock.calls[1][0])).toContain('/actions/act%3A0b5c1f9e-3f1a/revert');
    expect(fetchSpy.mock.calls[1][1]?.method).toBe('POST');
  });

  it('sends the typed connection name and the shown address with Auto', async () => {
    const fetchSpy = mockFetch();
    await actionsApi.setMode('conn-1', 'config_set', 'auto', {
      name: 'prod',
      address: '10.0.0.1:6379',
    });
    expect(JSON.parse(fetchSpy.mock.calls[0][1]?.body as string)).toEqual({
      mode: 'auto',
      confirmName: 'prod',
      confirmAddress: '10.0.0.1:6379',
    });
  });
});
