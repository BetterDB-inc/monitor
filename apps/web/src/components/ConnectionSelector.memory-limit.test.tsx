import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

const mockRefreshConnections = vi.fn().mockResolvedValue(undefined);

const connectionState = vi.hoisted(() => ({
  connections: [] as Array<Record<string, unknown>>,
}));

vi.mock('../hooks/useConnection', () => ({
  useConnection: () => ({
    currentConnection: null,
    connections: connectionState.connections,
    loading: false,
    error: null,
    setConnection: vi.fn(),
    refreshConnections: mockRefreshConnections,
    hasNoConnections: connectionState.connections.length === 0,
    autoRegisterNodesDefault: false,
  }),
}));

vi.mock('../api/client', () => ({
  fetchApi: vi.fn(),
  setCurrentConnectionId: vi.fn(),
}));

vi.mock('../api/databases', () => ({
  databasesApi: {
    list: vi.fn().mockResolvedValue([]),
    create: vi.fn(),
    credentials: vi.fn(),
    remove: vi.fn(),
  },
}));

vi.mock('../api/workspace', () => ({
  workspaceApi: {
    getMe: vi.fn().mockResolvedValue({ role: 'owner' }),
  },
}));

vi.mock('./ui/select', () => ({
  Select: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectValue: () => <span>Select</span>,
}));

vi.mock('./ui/dialog', () => ({
  Dialog: ({ children, open }: { children: React.ReactNode; open: boolean }) =>
    open ? <div role="dialog">{children}</div> : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
}));

vi.mock('../hooks/useCanMutate', () => ({
  useCanMutate: () => true,
}));

vi.mock('../hooks/useDiscoveredInstances', () => ({
  useDiscoveredInstances: () => ({
    instances: [],
    dismiss: vi.fn(),
    invalidate: vi.fn(),
  }),
}));

import { ConnectionSelector } from './ConnectionSelector';
import { fetchApi } from '../api/client';

const MIB = 1024 * 1024;

const plain = {
  id: 'plain',
  name: 'Cache',
  host: 'cache.local',
  port: 6379,
  isConnected: true,
  connectionType: 'direct',
};
const agent = {
  id: 'agent-1',
  name: 'Agent',
  host: 'agent',
  port: 0,
  isConnected: true,
  connectionType: 'agent',
};
const pushed = {
  id: 'pushed',
  name: 'Pushed',
  host: 'pushed.local',
  port: 6379,
  isConnected: true,
  connectionType: 'external',
};
const seed = {
  id: 'seed',
  name: 'Prod cluster',
  host: 'seed.local',
  port: 7001,
  isConnected: true,
  connectionType: 'direct',
  capabilities: { dbType: 'valkey', version: '8.0.0', clusterEnabled: true },
  memoryLimitBytes: 1024 * MIB,
};
const member = {
  id: 'member',
  name: 'Prod cluster · 10.0.0.2:7002',
  host: '10.0.0.2',
  port: 7002,
  isConnected: true,
  connectionType: 'direct',
  membership: { seedId: 'seed', nodeId: 'n1', origin: 'auto', source: 'cluster' },
  inheritedMemoryLimit: { bytes: 1024 * MIB, source: 'seed' },
};
const retired = {
  id: 'retired',
  name: 'Prod cluster · 10.0.0.3:7003',
  host: '10.0.0.3',
  port: 7003,
  isConnected: false,
  connectionType: 'direct',
  membership: { seedId: 'seed', nodeId: 'n2', origin: 'adopted', source: 'cluster', retiredAt: 1 },
};

type Call = [string, RequestInit | undefined];

function patchCalls(): Call[] {
  return (vi.mocked(fetchApi).mock.calls as Call[]).filter(([, init]) => init?.method === 'PATCH');
}

const row = (id: string) => within(screen.getByTestId(`manage-connection-${id}`));

function openManage() {
  render(<ConnectionSelector />);
  fireEvent.click(screen.getByText('⚙', { selector: 'button' }));
}

function typeLimit(id: string, mib: string) {
  fireEvent.click(row(id).getByRole('button', { name: 'Set' }));
  fireEvent.change(row(id).getByLabelText('Memory limit in MiB'), { target: { value: mib } });
  fireEvent.click(row(id).getByRole('button', { name: 'Save' }));
}

describe('ConnectionSelector - memory limit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchApi).mockResolvedValue({} as never);
    connectionState.connections = [plain, agent, pushed, seed, member, retired];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows the limit on a direct connection, a seed and its member', () => {
    openManage();

    expect(row('plain').getByTestId('memory-limit-plain')).toHaveTextContent('not set');
    expect(row('seed').getByTestId('memory-limit-seed')).toHaveTextContent('1 GiB');
    expect(row('member').getByTestId('memory-limit-member')).toHaveTextContent(
      '1 GiB, from the seed connection',
    );
  });

  it('only shows the limit an agent reported, which cannot be overridden', () => {
    connectionState.connections = [
      { ...agent, inheritedMemoryLimit: { bytes: 768 * MIB, source: 'platform' } },
    ];
    openManage();

    const line = row('agent-1').getByTestId('memory-limit-agent-1');
    expect(line.textContent).toContain('768 MiB');
    expect(row('agent-1').queryByRole('button', { name: 'Override' })).toBeNull();
  });

  it('shows none on an agent connection, an OTLP push connection and a retired member', () => {
    openManage();

    expect(row('agent-1').queryByTestId('memory-limit-agent-1')).toBeNull();
    expect(row('pushed').queryByTestId('memory-limit-pushed')).toBeNull();
    expect(row('retired').queryByTestId('memory-limit-retired')).toBeNull();
  });

  it('sends the limit in bytes for the connection of the row', async () => {
    openManage();

    typeLimit('plain', '768');

    await waitFor(() => expect(patchCalls()).toHaveLength(1));
    expect(patchCalls()[0][0]).toBe('/connections/plain/memory-limit');
    expect(patchCalls()[0][1]?.body).toBe('{"memoryLimitBytes":805306368}');
    await waitFor(() => expect(mockRefreshConnections).toHaveBeenCalled());
    await waitFor(() => expect(row('plain').queryByRole('button', { name: 'Save' })).toBeNull());
  });

  it('sends null to clear the limit of the row', async () => {
    openManage();

    fireEvent.click(row('seed').getByRole('button', { name: 'Change' }));
    fireEvent.click(row('seed').getByRole('button', { name: 'Clear' }));

    await waitFor(() => expect(patchCalls()).toHaveLength(1));
    expect(patchCalls()[0][0]).toBe('/connections/seed/memory-limit');
    expect(patchCalls()[0][1]?.body).toBe('{"memoryLimitBytes":null}');
  });

  it('says why a save failed and keeps the field open with what was typed', async () => {
    const alert = vi.fn();
    vi.stubGlobal('alert', alert);
    vi.mocked(fetchApi).mockRejectedValue(new Error('storage down'));
    openManage();

    typeLimit('plain', '768');

    await waitFor(() => expect(alert).toHaveBeenCalledWith('storage down'));
    await waitFor(() => expect(row('plain').getByRole('button', { name: 'Save' })).toBeEnabled());
    expect(row('plain').getByLabelText('Memory limit in MiB')).toHaveValue(768);
    expect(mockRefreshConnections).not.toHaveBeenCalled();
  });
});
