import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { AgentIdentity, FleetInstanceSummary } from '@betterdb/shared';
import { Fleet } from './Fleet';

const mockUsePolling = vi.fn();
const mockSetConnection = vi.fn();
vi.mock('../hooks/usePolling', () => ({ usePolling: (options: unknown) => mockUsePolling(options) }));
vi.mock('../hooks/useConnection', () => ({ useConnection: () => ({ setConnection: mockSetConnection }) }));

function row(id: string, name: string, over: Partial<FleetInstanceSummary> = {}): FleetInstanceSummary {
  return {
    connectionId: id,
    name,
    host: 'agent',
    port: 0,
    status: 'up',
    uptimeSec: 3600,
    memoryUsedBytes: 1024,
    memoryMaxBytes: null,
    memPct: null,
    opsPerSec: 10,
    connectedClients: 1,
    replicationRole: 'master',
    lastSeen: 1,
    ...over,
  };
}

function node(
  instance: string,
  pod: string,
  role: 'primary' | 'replica',
  over: Partial<AgentIdentity> = {},
  summary: Partial<FleetInstanceSummary> = {},
): FleetInstanceSummary {
  const namespace = over.namespace ?? 'databases';
  return row(`${namespace}-${pod}-${over.cluster ?? 'main'}`, `${namespace}/${instance}/${pod}`, {
    agentIdentity: {
      platform: 'openeverest',
      cluster: 'main',
      namespace: 'databases',
      instance,
      node: `id-${pod}`,
      nodeName: pod,
      role,
      ...over,
    },
    replicationRole: role === 'primary' ? 'master' : 'slave',
    ...summary,
  });
}

function renderFleet(instances: FleetInstanceSummary[]) {
  mockUsePolling.mockReturnValue({
    data: { overallStatus: 'healthy', instances, timestamp: 1 },
    error: null,
    loading: false,
    refresh: vi.fn(),
  });
  render(
    <MemoryRouter>
      <Fleet />
    </MemoryRouter>,
  );
}

function group(name: string): HTMLElement {
  return screen.getByRole('rowgroup', { name });
}

function nodeButtons(container: HTMLElement): string[] {
  return within(container)
    .getAllByRole('button', { name: /^Open .* in Dashboard$/ })
    .map((b) => b.textContent ?? '');
}

describe('Fleet OpenEverest instance groups', () => {
  beforeEach(() => {
    mockUsePolling.mockReset();
    mockSetConnection.mockReset();
  });

  const orders = [
    node('orders', 'valkey-orders-1-0-0', 'primary'),
    node('orders', 'valkey-orders-0-1-0', 'replica'),
    node('orders', 'valkey-orders-0-0-0', 'primary'),
  ];

  it('shows one namespace/instance group with its nodes by pod name and role', () => {
    renderFleet([row('direct', 'Direct', { host: 'h1', port: 6379 }), ...orders]);

    const orderGroup = group('databases/orders');
    expect(within(orderGroup).getByText('databases/orders')).toBeInTheDocument();
    expect(within(orderGroup).getByRole('button', { name: /3 nodes/i })).toHaveAttribute('aria-expanded', 'true');
    expect(nodeButtons(orderGroup)).toEqual(['valkey-orders-0-0-0', 'valkey-orders-0-1-0', 'valkey-orders-1-0-0']);
    const rows = within(orderGroup).getAllByRole('row').slice(1);
    expect(rows.map((r) => within(r).getByTestId(/^fleet-node-role-/).textContent)).toEqual([
      'primary',
      'replica',
      'primary',
    ]);
    expect(screen.getByRole('button', { name: 'Open Direct in Dashboard' })).toHaveTextContent('Direct');
  });

  it('collapses a group to its header and opens a node in the dashboard', () => {
    renderFleet(orders);
    fireEvent.click(within(group('databases/orders')).getByRole('button', { name: 'Open databases/orders/valkey-orders-0-1-0 in Dashboard' }));
    expect(mockSetConnection).toHaveBeenCalledWith('databases-valkey-orders-0-1-0-main');

    fireEvent.click(within(group('databases/orders')).getByRole('button', { name: /3 nodes/i }));
    expect(within(group('databases/orders')).getAllByRole('row')).toHaveLength(1);
  });

  it('keeps two instances and same-named instances in other namespaces apart', () => {
    renderFleet([
      ...orders,
      node('sessions', 'valkey-sessions-0-0-0', 'primary'),
      node('orders', 'valkey-orders-0-0-0', 'primary', { namespace: 'staging' }),
    ]);

    expect(nodeButtons(group('databases/orders'))).toHaveLength(3);
    expect(nodeButtons(group('databases/sessions'))).toEqual(['valkey-sessions-0-0-0']);
    expect(nodeButtons(group('staging/orders'))).toEqual(['valkey-orders-0-0-0']);
  });

  it('names the cluster only when the instances span more than one cluster', () => {
    renderFleet([orders[0], node('orders', 'valkey-orders-0-0-0', 'primary', { cluster: 'east' })]);
    const groups = screen.getAllByRole('rowgroup', { name: 'databases/orders' });
    expect(groups).toHaveLength(2);
    expect(groups.map((g) => (within(g).queryByText('main') ? 'main' : within(g).queryByText('east') ? 'east' : null)).sort()).toEqual([
      'east',
      'main',
    ]);
  });

  it('tells two clusters both named main apart by a short cluster id', () => {
    renderFleet([
      node('orders', 'valkey-orders-0-0-0', 'primary', { clusterId: '9336879f-70a0-49ff-8b7d-c52428770aa1' }),
      {
        ...node('orders', 'valkey-orders-0-0-0', 'primary', { clusterId: '1c0ffee0-1111-2222-3333-444455556666' }),
        connectionId: 'other-main',
      },
    ]);
    const labels = screen
      .getAllByRole('rowgroup', { name: 'databases/orders' })
      .map((g) => within(g).queryByText(/^main \(/)?.textContent);
    expect(labels).toEqual(['main (9336879f)', 'main (1c0ffee0)']);
  });

  it('does not name the cluster when every instance is in one', () => {
    renderFleet(orders);
    expect(within(group('databases/orders')).queryByText('main')).toBeNull();
  });

  it('keeps the chosen memory sort inside a group, pod name breaking ties', () => {
    renderFleet([
      node('orders', 'valkey-orders-0-0-0', 'primary', {}, { memPct: 10 }),
      node('orders', 'valkey-orders-0-1-0', 'replica', {}, { memPct: 80 }),
      node('orders', 'valkey-orders-1-1-0', 'replica', {}, { memPct: 40 }),
      node('orders', 'valkey-orders-1-0-0', 'primary', {}, { memPct: 40 }),
    ]);
    expect(nodeButtons(group('databases/orders'))).toEqual([
      'valkey-orders-0-0-0',
      'valkey-orders-0-1-0',
      'valkey-orders-1-0-0',
      'valkey-orders-1-1-0',
    ]);

    fireEvent.change(screen.getByRole('combobox', { name: 'Sort by' }), { target: { value: 'memory' } });

    expect(nodeButtons(group('databases/orders'))).toEqual([
      'valkey-orders-0-1-0',
      'valkey-orders-1-0-0',
      'valkey-orders-1-1-0',
      'valkey-orders-0-0-0',
    ]);
  });

  it('shows the live replication role over the role the agent connected with', () => {
    renderFleet([node('orders', 'valkey-orders-0-0-0', 'primary', {}, { replicationRole: 'slave' })]);
    const [nodeRow] = within(group('databases/orders')).getAllByRole('row').slice(1);
    expect(within(nodeRow).getByTestId(/^fleet-node-role-/).textContent).toBe('replica');
    expect(nodeRow.textContent).not.toContain('primary');
    expect(nodeRow.textContent).not.toContain('master');
  });

  it('falls back to the role the agent connected with while no live role is known', () => {
    renderFleet([node('orders', 'valkey-orders-0-0-0', 'replica', {}, { replicationRole: null })]);
    const [nodeRow] = within(group('databases/orders')).getAllByRole('row').slice(1);
    expect(within(nodeRow).getByTestId(/^fleet-node-role-/).textContent).toBe('replica');
  });

  it('finds a node by its full name and shows it inside its group', () => {
    renderFleet([row('direct', 'Direct'), ...orders]);
    fireEvent.change(screen.getByPlaceholderText('Search by name or host…'), {
      target: { value: 'databases/orders/valkey-orders-0-1' },
    });
    expect(nodeButtons(group('databases/orders'))).toEqual(['valkey-orders-0-1-0']);
    expect(screen.queryByText('Direct')).toBeNull();
  });

  it('counts nodes that are not up on the group header', () => {
    renderFleet([orders[0], { ...orders[1], status: 'down' }]);
    expect(within(group('databases/orders')).getByText('1 not up')).toBeInTheDocument();
  });

  it('counts a group\'s nodes before the search and status filters, in the singular for one', () => {
    renderFleet([...orders, { ...node('sessions', 'valkey-sessions-0-0-0', 'primary'), status: 'down' }]);
    fireEvent.change(screen.getByPlaceholderText('Search by name or host…'), {
      target: { value: 'valkey-orders-0-1' },
    });
    expect(within(group('databases/orders')).getByText('3 nodes')).toBeInTheDocument();
    expect(nodeButtons(group('databases/orders'))).toEqual(['valkey-orders-0-1-0']);

    fireEvent.change(screen.getByPlaceholderText('Search by name or host…'), { target: { value: '' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Filter by status' }), { target: { value: 'down' } });
    expect(within(group('databases/sessions')).getByRole('button', { name: '1 node' })).toHaveTextContent('1 node');
    expect(screen.queryByRole('rowgroup', { name: 'databases/orders' })).toBeNull();
  });

  it('does not count nodes still waiting for their first poll as not up', () => {
    renderFleet([
      orders[0],
      { ...orders[1], status: 'unknown', waiting: true },
      { ...orders[2], status: 'unknown', error: 'Timed out' },
    ]);
    expect(within(group('databases/orders')).getByText('1 not up')).toBeInTheDocument();
  });

  it('counts not-up nodes across the whole group, not only the filtered ones', () => {
    renderFleet([orders[0], { ...orders[1], status: 'down' }, { ...orders[2], status: 'down' }]);
    fireEvent.change(screen.getByPlaceholderText('Search by name or host…'), {
      target: { value: 'valkey-orders-0-0' },
    });
    expect(within(group('databases/orders')).getByText('2 not up')).toBeInTheDocument();
  });

  it('keeps standalone rows mounted when a poll moves a group ahead of them', () => {
    const standalone = row('solo', 'solo', { opsPerSec: 50 });
    const poll = (ops: number) => ({
      data: {
        overallStatus: 'healthy',
        instances: [standalone, node('orders', 'orders-0', 'primary', {}, { opsPerSec: ops })],
        timestamp: ops,
      },
      error: null,
      loading: false,
      refresh: vi.fn(),
    });
    mockUsePolling.mockReturnValue(poll(10));
    const view = render(
      <MemoryRouter>
        <Fleet />
      </MemoryRouter>,
    );
    fireEvent.change(screen.getByLabelText('Sort by'), { target: { value: 'ops' } });
    const before = screen.getByRole('button', { name: 'Open solo in Dashboard' });

    mockUsePolling.mockReturnValue(poll(100));
    view.rerender(
      <MemoryRouter>
        <Fleet />
      </MemoryRouter>,
    );

    const tbodies = screen.getAllByRole('rowgroup').filter((el) => el.tagName === 'TBODY');
    expect(within(tbodies[0]).queryByRole('button', { name: 'Open solo in Dashboard' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Open solo in Dashboard' })).toBe(before);
  });

  it('keeps a focused standalone row when a poll swaps it with its neighbour', () => {
    const poll = (soloOps: number) => ({
      data: {
        overallStatus: 'healthy',
        instances: [row('solo', 'solo', { opsPerSec: soloOps }), row('other', 'other', { opsPerSec: 50 })],
        timestamp: soloOps,
      },
      error: null,
      loading: false,
      refresh: vi.fn(),
    });
    mockUsePolling.mockReturnValue(poll(100));
    const view = render(
      <MemoryRouter>
        <Fleet />
      </MemoryRouter>,
    );
    fireEvent.change(screen.getByLabelText('Sort by'), { target: { value: 'ops' } });
    const before = screen.getByRole('button', { name: 'Open solo in Dashboard' });
    before.focus();

    mockUsePolling.mockReturnValue(poll(10));
    view.rerender(
      <MemoryRouter>
        <Fleet />
      </MemoryRouter>,
    );

    expect(nodeButtons(document.body)).toEqual([expect.stringContaining('other'), expect.stringContaining('solo')]);
    expect(screen.getByRole('button', { name: 'Open solo in Dashboard' })).toBe(before);
    expect(document.activeElement).toBe(before);
  });

  it('renders connections without an identity as before', () => {
    renderFleet([row('direct', 'Direct', { clusterSeedName: 'prod' })]);
    expect(screen.queryAllByRole('rowgroup', { name: /\// })).toHaveLength(0);
    expect(screen.getByText('node of prod')).toBeInTheDocument();
    expect(screen.queryByTestId(/^fleet-node-role-/)).toBeNull();
  });
});
