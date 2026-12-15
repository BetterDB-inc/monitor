import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';

const mockRefreshConnections = vi.fn().mockResolvedValue(undefined);
const mockSetConnection = vi.fn();

function node(pod: string, role: 'primary' | 'replica', instance = 'orders') {
  return {
    id: pod,
    name: `databases/${instance}/${pod}`,
    host: 'agent',
    port: 0,
    isConnected: true,
    connectionType: 'agent',
    agentIdentity: {
      platform: 'openeverest',
      cluster: 'main',
      namespace: 'databases',
      instance,
      node: `id-${pod}`,
      nodeName: pod,
      role,
    },
  };
}

const plain = { id: 'plain', name: 'Prod', host: 'localhost', port: 6379, isConnected: true };

const connectionState = vi.hoisted(() => {
  return { connections: [] as Array<Record<string, unknown>>, error: null as string | null };
});

vi.mock('../hooks/useConnection', () => ({
  useConnection: () => ({
    currentConnection: null,
    connections: connectionState.connections,
    loading: false,
    error: connectionState.error,
    setConnection: mockSetConnection,
    refreshConnections: mockRefreshConnections,
    hasNoConnections: connectionState.connections.length === 0,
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

describe('ConnectionSelector - Manage Connections groups OpenEverest nodes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    connectionState.error = null;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lists each instance under one namespace/instance heading, nodes by pod name with their role', () => {
    connectionState.connections = [
      plain,
      node('valkey-orders-1-0-0', 'primary'),
      node('valkey-sessions-0-0-0', 'primary', 'sessions'),
      node('valkey-orders-0-1-0', 'replica'),
      node('valkey-orders-0-0-0', 'primary'),
    ];
    render(<ConnectionSelector />);
    fireEvent.click(screen.getByText('⚙', { selector: 'button' }));

    const dialog = screen.getByRole('dialog');
    const orders = within(dialog).getByRole('group', { name: 'databases/orders' });
    expect(within(orders).getByText('databases/orders')).toBeInTheDocument();
    const rows = within(orders).getAllByTestId(/^manage-connection-/);
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringMatching(/valkey-orders-0-0-0.*primary/),
      expect.stringMatching(/valkey-orders-0-1-0.*replica/),
      expect.stringMatching(/valkey-orders-1-0-0.*primary/),
    ]);
    const sessions = within(dialog).getByRole('group', { name: 'databases/sessions' });
    expect(within(sessions).getAllByTestId(/^manage-connection-/)).toHaveLength(1);
    expect(within(dialog).getByText('Prod')).toBeInTheDocument();
  });

  it('tells two clusters both named main apart by a short cluster id', () => {
    const first = node('valkey-orders-0-0-0', 'primary');
    const second = node('valkey-orders-0-0-0', 'primary');
    connectionState.connections = [
      { ...first, agentIdentity: { ...first.agentIdentity, clusterId: '9336879f-70a0-49ff-8b7d-c52428770aa1' } },
      { ...second, id: 'other-main', agentIdentity: { ...second.agentIdentity, clusterId: '1c0ffee0-1111-2222-3333-444455556666' } },
    ];
    render(<ConnectionSelector />);
    fireEvent.click(screen.getByText('⚙', { selector: 'button' }));

    const groups = within(screen.getByRole('dialog')).getAllByRole('group', { name: 'databases/orders' });
    expect(groups).toHaveLength(2);
    expect(within(groups[0]).getByText('main (9336879f)')).toBeInTheDocument();
    expect(within(groups[1]).getByText('main (1c0ffee0)')).toBeInTheDocument();
  });

  it('renders connections without an identity without any group', () => {
    connectionState.connections = [plain];
    render(<ConnectionSelector />);
    fireEvent.click(screen.getByText('⚙', { selector: 'button' }));

    expect(within(screen.getByRole('dialog')).queryAllByRole('group')).toHaveLength(0);
  });
});
