import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

// The cluster state is still the previous connection's, right after switching to a proxy.
vi.mock('../hooks/useConnection', () => ({
  useConnection: () => ({
    currentConnection: {
      id: 'proxy-1',
      capabilities: { dbType: 'valkey', version: '9.1.0', isProxy: true },
    },
    refreshConnections: vi.fn(),
  }),
}));
vi.mock('../hooks/useCluster', () => ({
  useCluster: () => ({
    isClusterMode: true,
    isLoading: false,
    error: null,
    info: { cluster_state: 'ok' },
    nodes: [{ id: 'n1', address: 'n1.internal:6379', flags: ['master'], slots: [[0, 16383]] }],
    masters: [],
    replicas: [],
    slotStats: null,
    slotStatsFailedNodes: [],
    hasSlotStats: false,
    health: {
      status: 'healthy',
      slotsOk: 16384,
      slotsFail: 0,
      slotsPfail: 0,
      slotsAssigned: 16384,
      totalSlots: 16384,
    },
    refetch: vi.fn(),
  }),
}));
vi.mock('../hooks/usePolling', () => ({
  usePolling: () => ({ data: null, error: null, loading: false, refresh: vi.fn() }),
}));
vi.mock('../hooks/useClusterDisagreements', () => ({
  useClusterDisagreements: () => ({ licensed: true, licenseLoading: false, summary: undefined, error: null }),
}));
vi.mock('../components/cluster/ClusterHealthCard', () => ({ ClusterHealthCard: () => null }));
vi.mock('../components/cluster/ClusterTopology', () => ({ ClusterTopology: () => null }));
vi.mock('../components/cluster/SlotHeatmap', () => ({ SlotHeatmap: () => null }));
vi.mock('../components/cluster/ClusterNodesTable', () => ({ ClusterNodesTable: () => null }));
vi.mock('../components/cluster/AvailabilityZonesDialog', () => ({
  AvailabilityZonesDialog: () => null,
}));
vi.mock('../components/cluster/NodeStatsComparison', () => ({ NodeStatsComparison: () => null }));
vi.mock('../components/cluster/ClusterSlowlog', () => ({ ClusterSlowlog: () => null }));
vi.mock('../components/cluster/ReplicationLag', () => ({ ReplicationLag: () => null }));
vi.mock('../components/cluster/SlotMigrations', () => ({ SlotMigrations: () => null }));
vi.mock('../components/cluster/RaftHealthPanel', () => ({ RaftHealthPanel: () => null }));
vi.mock('../components/cluster/PlacementCard', () => ({ PlacementCard: () => null }));
vi.mock('../components/cluster/ScaleRecommendationCard', () => ({
  ScaleRecommendationCard: () => null,
}));

import { ClusterDashboard } from './ClusterDashboard';

describe('ClusterDashboard through valkey-proxy', () => {
  it("says the proxy hides the cluster, even while the cluster state is the previous connection's", () => {
    render(
      <MemoryRouter>
        <ClusterDashboard />
      </MemoryRouter>,
    );
    expect(screen.getByText('Connected through valkey-proxy')).toBeTruthy();
    expect(screen.queryByText('Standalone Mode')).toBeNull();
  });
});
