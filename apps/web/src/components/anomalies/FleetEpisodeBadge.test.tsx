import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import type { AnomalyEvent } from '@/types/anomaly';

const getAnomalyEvents = vi.hoisted(() => vi.fn());

vi.mock('@/api/metrics', () => ({ metricsApi: { getAnomalyEvents } }));
vi.mock('@/hooks/useConnection', () => ({
  useConnection: () => ({
    connections: [
      { id: 'conn-1', name: 'cache-node-1' },
      { id: 'conn-2', name: 'cache-node-2' },
    ],
  }),
}));

import { FleetEpisodeBadge } from './FleetEpisodeBadge';

function event(overrides: Partial<AnomalyEvent>): AnomalyEvent {
  return {
    id: 'evt',
    timestamp: 1_700_000_000_000,
    metricType: 'ops_per_sec',
    anomalyType: 'spike',
    severity: 'warning',
    value: 400,
    baseline: 100,
    stdDev: 50,
    zScore: 6,
    threshold: 2,
    message: 'ops_per_sec spike',
    resolved: false,
    ...overrides,
  };
}

function show(e: AnomalyEvent) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <FleetEpisodeBadge event={e} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('FleetEpisodeBadge', () => {
  beforeEach(() => getAnomalyEvents.mockReset());

  it('shows how many nodes a cluster-wide finding covers', () => {
    show(event({ id: 'lead-1', clusterWide: true, affectedConnections: 10, scopeConnections: 12 }));
    expect(screen.getByRole('button', { name: /10 of 12 nodes/ })).toBeTruthy();
  });

  it('lists the affected nodes when expanded', async () => {
    getAnomalyEvents.mockResolvedValue([
      event({ id: 'lead-1', connectionId: 'conn-1', clusterWide: true }),
      event({ id: 'm1', connectionId: 'conn-2', fleetEpisodeId: 'lead-1' }),
      event({ id: 'm2', connectionId: 'conn-2', fleetEpisodeId: 'lead-1' }),
    ]);
    show(
      event({ id: 'lead-1', connectionId: 'conn-1', clusterWide: true, affectedConnections: 2, scopeConnections: 3 }),
    );
    fireEvent.click(screen.getByRole('button', { name: /2 of 3 nodes/ }));
    expect(await screen.findByText('cache-node-2')).toBeTruthy();
    expect(screen.getByText('cache-node-1')).toBeTruthy();
    expect(screen.getAllByText('cache-node-2')).toHaveLength(1);
    expect(getAnomalyEvents).toHaveBeenCalledWith(expect.objectContaining({ fleetEpisodeId: 'lead-1' }));
  });

  it('lists nodes that joined during the hold apart from the counted ones', async () => {
    const t = 1_700_000_000_000;
    getAnomalyEvents.mockResolvedValue([
      event({ id: 'late', connectionId: 'conn-3', fleetEpisodeId: 'lead-1', fleetJoinedLate: true, timestamp: t - 5_000 }),
      event({ id: 'lead-1', connectionId: 'conn-1', clusterWide: true, timestamp: t }),
      event({ id: 'm1', connectionId: 'conn-2', fleetEpisodeId: 'lead-1', timestamp: t + 1_000 }),
    ]);
    show(
      event({ id: 'lead-1', connectionId: 'conn-1', clusterWide: true, affectedConnections: 2, scopeConnections: 3 }),
    );
    fireEvent.click(screen.getByRole('button', { name: /2 of 3 nodes/ }));
    const later = await screen.findByText('Joined after the alert:');
    expect(later.compareDocumentPosition(screen.getByText('cache-node-2'))).toBe(Node.DOCUMENT_POSITION_PRECEDING);
    expect(later.compareDocumentPosition(screen.getByText('conn-3'))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('marks a member of a cluster-wide finding', () => {
    show(event({ fleetEpisodeId: 'lead-1' }));
    expect(screen.getByText('part of a cluster-wide spike')).toBeTruthy();
  });

  it('says drop for a cluster-wide drop', () => {
    show(event({ anomalyType: 'drop', fleetEpisodeId: 'lead-1' }));
    expect(screen.getByText('part of a cluster-wide drop')).toBeTruthy();
  });

  it('renders nothing for a plain finding', () => {
    const { container } = show(event({}));
    expect(container.textContent).toBe('');
  });
});
