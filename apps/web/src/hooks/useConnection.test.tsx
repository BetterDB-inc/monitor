import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONNECTION_STORAGE_KEY,
  CONNECTIONS_REFRESH_MS,
  useConnectionState,
  type Connection,
} from './useConnection';

const mocks = vi.hoisted(() => {
  return { fetchApi: vi.fn(), setCurrentConnectionId: vi.fn() };
});

vi.mock('../api/client', () => {
  return { fetchApi: mocks.fetchApi, setCurrentConnectionId: mocks.setCurrentConnectionId };
});

function connection(id: string): Connection {
  return { id, name: id, host: '127.0.0.1', port: 6379, isConnected: true };
}

function connectionsResponse(ids: string[]): { connections: Connection[]; currentId: null } {
  return { connections: ids.map(connection), currentId: null };
}

describe('useConnectionState', () => {
  beforeEach(() => {
    mocks.fetchApi.mockReset();
    mocks.fetchApi.mockResolvedValue(connectionsResponse([]));
    mocks.setCurrentConnectionId.mockReset();
    window.localStorage.clear();
    window.history.replaceState(null, '', '/');
  });

  const loadWith = async (ids: string[], expected: string) => {
    mocks.fetchApi.mockResolvedValueOnce(connectionsResponse(ids));
    const hook = renderHook(() => useConnectionState());
    await waitFor(() => {
      expect(hook.result.current.currentConnection?.id).toBe(expected);
    });
    return hook;
  };

  it('opens the connection named in the URL', async () => {
    window.history.replaceState(null, '', '/slowlog?connection=conn-2');
    await loadWith(['conn-1', 'conn-2'], 'conn-2');
    expect(mocks.setCurrentConnectionId).toHaveBeenLastCalledWith('conn-2');
  });

  it('reopens the last chosen connection after a reload', async () => {
    const first = await loadWith(['conn-1', 'conn-2'], 'conn-1');
    act(() => {
      first.result.current.setConnection('conn-2');
    });
    first.unmount();

    await loadWith(['conn-1', 'conn-2'], 'conn-2');
  });

  it('prefers the URL over the remembered connection', async () => {
    window.localStorage.setItem(CONNECTION_STORAGE_KEY, 'conn-3');
    window.history.replaceState(null, '', '/?connection=conn-2');
    await loadWith(['conn-1', 'conn-2', 'conn-3'], 'conn-2');
  });

  it('keeps the URL connection when the address changes before connections load', async () => {
    window.history.replaceState(null, '', '/team?connection=conn-2');
    let finish: (value: unknown) => void = () => undefined;
    mocks.fetchApi.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { result } = renderHook(() => useConnectionState());

    window.history.replaceState(null, '', '/settings?section=team');
    await act(async () => {
      finish(connectionsResponse(['conn-1', 'conn-2']));
    });

    expect(result.current.currentConnection?.id).toBe('conn-2');
  });

  it('still opens the URL connection when the first load fails', async () => {
    window.history.replaceState(null, '', '/?connection=conn-2');
    mocks.fetchApi.mockRejectedValueOnce(new Error('offline'));
    const { result } = renderHook(() => useConnectionState());
    await waitFor(() => {
      expect(result.current.error).toBe('offline');
    });

    window.history.replaceState(null, '', '/');
    mocks.fetchApi.mockResolvedValueOnce(connectionsResponse(['conn-1', 'conn-2']));
    await act(async () => {
      await result.current.refreshConnections();
    });

    expect(result.current.currentConnection?.id).toBe('conn-2');
  });

  it('prefers the remembered connection over the server default', async () => {
    window.localStorage.setItem(CONNECTION_STORAGE_KEY, 'conn-2');
    mocks.fetchApi.mockResolvedValueOnce({ connections: [connection('conn-1'), connection('conn-2')], currentId: 'conn-1' });
    const { result } = renderHook(() => useConnectionState());
    await waitFor(() => {
      expect(result.current.currentConnection?.id).toBe('conn-2');
    });
  });

  it('ignores another tab’s pick when the current connection is removed', async () => {
    const { result } = await loadWith(['conn-1', 'conn-2', 'conn-3'], 'conn-1');
    window.localStorage.setItem(CONNECTION_STORAGE_KEY, 'conn-3');

    mocks.fetchApi.mockResolvedValueOnce(connectionsResponse(['conn-2', 'conn-3']));
    await act(async () => {
      await result.current.refreshConnections();
    });

    expect(result.current.currentConnection?.id).toBe('conn-2');
  });

  it('falls back to the default when the remembered connection is gone', async () => {
    window.localStorage.setItem(CONNECTION_STORAGE_KEY, 'gone');
    window.history.replaceState(null, '', '/?connection=also-gone');
    await loadWith(['conn-1', 'conn-2'], 'conn-1');
  });

  it('moves off a connection that no longer exists instead of holding a dead selection', async () => {
    mocks.fetchApi.mockResolvedValueOnce(connectionsResponse(['conn-1', 'conn-2']));

    const { result } = renderHook(() => {
      return useConnectionState();
    });

    await waitFor(() => {
      expect(result.current.currentConnection?.id).toBe('conn-1');
    });

    mocks.fetchApi.mockResolvedValueOnce(connectionsResponse(['conn-2']));

    await act(async () => {
      await result.current.refreshConnections();
    });

    expect(result.current.currentConnection?.id).toBe('conn-2');
    expect(mocks.setCurrentConnectionId).toHaveBeenLastCalledWith('conn-2');
  });

  it('never falls back to a retired member when nothing is connected', async () => {
    const retired: Connection = {
      ...connection('retired'),
      isConnected: false,
      membership: { seedId: 'seed', nodeId: 'n1', origin: 'auto', source: 'cluster', retiredAt: 1 },
    };
    const idle: Connection = { ...connection('idle'), isConnected: false };
    mocks.fetchApi.mockResolvedValueOnce({ connections: [retired, idle], currentId: 'retired' });

    const { result } = renderHook(() => {
      return useConnectionState();
    });

    await waitFor(() => {
      expect(result.current.currentConnection?.id).toBe('idle');
    });
  });

  it('moves off a selected member once it leaves its cluster', async () => {
    const member: Connection = { ...connection('member'), membership: { seedId: 'seed', nodeId: 'n1', origin: 'auto' } };
    mocks.fetchApi.mockResolvedValueOnce({ connections: [member, connection('other')], currentId: 'member' });

    const { result } = renderHook(() => {
      return useConnectionState();
    });

    await waitFor(() => {
      expect(result.current.currentConnection?.id).toBe('member');
    });

    const retired: Connection = { ...member, membership: { ...member.membership!, retiredAt: 1 } };
    mocks.fetchApi.mockResolvedValueOnce({ connections: [retired, connection('other')], currentId: 'member' });

    await act(async () => {
      await result.current.refreshConnections();
    });

    expect(result.current.currentConnection?.id).toBe('other');
  });

  it('refreshes the selected connection when it changes in place', async () => {
    mocks.fetchApi.mockResolvedValueOnce({ connections: [connection('conn-1')], currentId: 'conn-1' });

    const { result } = renderHook(() => {
      return useConnectionState();
    });

    await waitFor(() => {
      expect(result.current.currentConnection?.id).toBe('conn-1');
    });
    const before = result.current.currentConnection;

    const adopted: Connection = {
      ...connection('conn-1'),
      isConnected: false,
      membership: { seedId: 'seed', nodeId: 'n1', origin: 'adopted', source: 'cluster' },
    };
    mocks.fetchApi.mockResolvedValueOnce({ connections: [adopted], currentId: 'conn-1' });
    await act(async () => {
      await result.current.refreshConnections();
    });

    expect(result.current.currentConnection).toEqual(adopted);

    mocks.fetchApi.mockResolvedValueOnce({ connections: [{ ...adopted }], currentId: 'conn-1' });
    const refreshed = result.current.currentConnection;
    await act(async () => {
      await result.current.refreshConnections();
    });

    expect(result.current.currentConnection).toBe(refreshed);
    expect(refreshed).not.toBe(before);
  });

  it('stays on an adopted connection after it leaves its cluster', async () => {
    const adopted: Connection = {
      ...connection('adopted'),
      membership: { seedId: 'seed', nodeId: 'n1', origin: 'adopted', source: 'cluster' },
    };
    mocks.fetchApi.mockResolvedValueOnce({ connections: [adopted, connection('other')], currentId: 'adopted' });

    const { result } = renderHook(() => {
      return useConnectionState();
    });

    await waitFor(() => {
      expect(result.current.currentConnection?.id).toBe('adopted');
    });

    const retired: Connection = { ...adopted, membership: { ...adopted.membership!, retiredAt: 1 } };
    mocks.fetchApi.mockResolvedValueOnce({ connections: [retired, connection('other')], currentId: 'adopted' });

    await act(async () => {
      await result.current.refreshConnections();
    });

    expect(result.current.currentConnection).toEqual(retired);
  });

  it('keeps a switch made while a refresh was in flight', async () => {
    mocks.fetchApi.mockResolvedValueOnce(connectionsResponse(['conn-1', 'conn-2']));

    const { result } = renderHook(() => {
      return useConnectionState();
    });

    await waitFor(() => {
      expect(result.current.currentConnection?.id).toBe('conn-1');
    });

    let finish: (value: unknown) => void = () => undefined;
    mocks.fetchApi.mockImplementation((url: string) => {
      if (url !== '/connections') {
        return Promise.resolve({});
      }
      return new Promise((resolve) => {
        finish = resolve;
      });
    });

    let refresh: Promise<void> = Promise.resolve();
    act(() => {
      refresh = result.current.refreshConnections();
    });
    act(() => {
      result.current.setConnection('conn-2');
    });

    await act(async () => {
      finish({
        connections: [{ ...connection('conn-1'), isConnected: false }, connection('conn-2')],
        currentId: null,
      });
      await refresh;
    });

    expect(result.current.currentConnection?.id).toBe('conn-2');
  });

  it('keeps a retired member the user chose to view', async () => {
    const retired: Connection = {
      ...connection('retired'),
      membership: { seedId: 'seed', nodeId: 'n1', origin: 'auto', retiredAt: 1 },
    };
    mocks.fetchApi.mockResolvedValue({ connections: [connection('other'), retired], currentId: null });

    const { result } = renderHook(() => {
      return useConnectionState();
    });

    await waitFor(() => {
      expect(result.current.currentConnection?.id).toBe('other');
    });

    act(() => {
      result.current.setConnection('retired');
    });

    await act(async () => {
      await result.current.refreshConnections();
    });

    expect(result.current.currentConnection?.id).toBe('retired');
  });

  it('clears the selection when the last connection is removed', async () => {
    mocks.fetchApi.mockResolvedValueOnce(connectionsResponse(['conn-1']));

    const { result } = renderHook(() => {
      return useConnectionState();
    });

    await waitFor(() => {
      expect(result.current.currentConnection?.id).toBe('conn-1');
    });

    mocks.fetchApi.mockResolvedValueOnce(connectionsResponse([]));

    await act(async () => {
      await result.current.refreshConnections();
    });

    expect(result.current.currentConnection).toBeNull();
    expect(result.current.hasNoConnections).toBe(true);
  });

  it('keeps the selection when it is still listed', async () => {
    mocks.fetchApi.mockResolvedValueOnce(connectionsResponse(['conn-1', 'conn-2']));

    const { result } = renderHook(() => {
      return useConnectionState();
    });

    await waitFor(() => {
      expect(result.current.currentConnection?.id).toBe('conn-1');
    });

    act(() => {
      result.current.setConnection('conn-2');
    });

    mocks.fetchApi.mockResolvedValue(connectionsResponse(['conn-1', 'conn-2']));

    await act(async () => {
      await result.current.refreshConnections();
    });

    expect(result.current.currentConnection?.id).toBe('conn-2');
  });

  it('picks up children added by background topology reconciliation', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mocks.fetchApi.mockResolvedValue({
        connections: [{ ...connection('seed'), autoRegisterNodes: true }],
        currentId: null,
      });
      const { result } = renderHook(() => useConnectionState());
      await waitFor(() => expect(result.current.connections).toHaveLength(1));

      const child = { ...connection('child'), membership: { seedId: 'seed', nodeId: 'n', origin: 'auto' as const } };
      mocks.fetchApi.mockResolvedValue({
        connections: [{ ...connection('seed'), autoRegisterNodes: true }, child],
        currentId: null,
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(CONNECTIONS_REFRESH_MS);
      });

      expect(result.current.connections.map((c) => c.id)).toEqual(['seed', 'child']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('polls for children when Sentinel auto-registration is on by default', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mocks.fetchApi.mockResolvedValue({
        connections: [connection('sentinels')],
        currentId: null,
        autoRegisterNodesDefault: false,
        autoRegisterSentinelNodesDefault: true,
      });
      const { result } = renderHook(() => useConnectionState());
      await waitFor(() => expect(result.current.connections).toHaveLength(1));

      const child = { ...connection('child'), membership: { seedId: 'sentinels', nodeId: 'n', origin: 'auto' as const } };
      mocks.fetchApi.mockResolvedValue({
        connections: [connection('sentinels'), child],
        currentId: null,
        autoRegisterNodesDefault: false,
        autoRegisterSentinelNodesDefault: true,
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(CONNECTIONS_REFRESH_MS);
      });

      expect(result.current.connections.map((c) => c.id)).toEqual(['sentinels', 'child']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes agent connections so their role follows a failover', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const identity = {
        platform: 'openeverest' as const,
        cluster: 'main',
        namespace: 'ns',
        instance: 'db',
        node: 'n1',
      };
      mocks.fetchApi.mockResolvedValue({
        connections: [{ ...connection('pod-0'), agentIdentity: { ...identity, role: 'primary' as const } }],
        currentId: null,
      });
      const { result } = renderHook(() => useConnectionState());
      await waitFor(() => expect(result.current.connections).toHaveLength(1));

      mocks.fetchApi.mockResolvedValue({
        connections: [{ ...connection('pod-0'), agentIdentity: { ...identity, role: 'replica' as const } }],
        currentId: null,
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(CONNECTIONS_REFRESH_MS);
      });

      expect(result.current.connections[0].agentIdentity?.role).toBe('replica');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not poll when no connection follows cluster topology', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mocks.fetchApi.mockResolvedValue(connectionsResponse(['conn-1']));
      const { result } = renderHook(() => useConnectionState());
      await waitFor(() => expect(result.current.connections).toHaveLength(1));
      const calls = mocks.fetchApi.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(CONNECTIONS_REFRESH_MS * 2);
      });
      expect(mocks.fetchApi.mock.calls.length).toBe(calls);
    } finally {
      vi.useRealTimers();
    }
  });
});
