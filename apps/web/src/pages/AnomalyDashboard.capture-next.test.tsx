import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

const { OWN, SEED_FILED, GROUP } = vi.hoisted(() => {
  const event = (id: string, connectionId: string, message: string) => ({
    id,
    timestamp: Date.now() - 60_000,
    metricType: 'replication_lag',
    anomalyType: 'spike',
    severity: 'warning',
    value: 9,
    baseline: 1,
    stdDev: 1,
    zScore: 3,
    threshold: 2,
    message,
    resolved: false,
    connectionId,
    node: { nodeId: 'n2', address: '10.0.0.2:6379', role: 'replica' },
  });
  const OWN = event('evt-own', 'replica-1', 'Own warning');
  const SEED_FILED = event('evt-seed', 'seed-1', 'Seed-filed warning');
  return {
    OWN,
    SEED_FILED,
    GROUP: {
      correlationId: 'grp-1',
      timestamp: Date.now() - 60_000,
      anomalies: [OWN, SEED_FILED],
      pattern: 'unknown',
      diagnosis: 'Replica falling behind',
      recommendations: [],
      severity: 'warning',
    },
  };
});

vi.mock('../hooks/useConnection', () => ({
  useConnection: () => ({ currentConnection: { id: 'replica-1' } }),
}));
vi.mock('../hooks/useLicense', () => ({
  useLicense: () => ({ hasFeature: () => true }),
}));
vi.mock('../api/metrics', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/metrics')>();
  return {
    ...actual,
    metricsApi: {
      getAnomalySummary: vi.fn().mockResolvedValue({
        totalEvents: 2,
        totalGroups: 1,
        bySeverity: {},
        byMetric: {},
        byPattern: {},
        activeEvents: 2,
        resolvedEvents: 0,
      }),
      getAnomalyEvents: vi.fn().mockResolvedValue([OWN, SEED_FILED]),
      getAnomalyCoverage: vi.fn().mockResolvedValue([]),
      getHotShards: vi.fn().mockResolvedValue([]),
      getAnomalyGroups: vi.fn().mockResolvedValue([GROUP]),
      getIncidents: vi.fn().mockResolvedValue([]),
      getReplicationDivergence: vi.fn().mockResolvedValue([]),
      getAnomalyBuffers: vi.fn().mockResolvedValue([]),
    },
  };
});

import { AnomalyDashboard } from './AnomalyDashboard';

function renderDashboard() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/anomalies']}>
        <AnomalyDashboard />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function rowOf(text: string): HTMLElement {
  const row = screen.getByText(text).closest('.rounded-lg.border');
  if (!(row instanceof HTMLElement)) throw new Error(`no row for ${text}`);
  return row;
}

describe('AnomalyDashboard capture next', () => {
  it('offers Capture next only on events filed under the selected connection', async () => {
    renderDashboard();
    await screen.findByText('Seed-filed warning');

    expect(within(rowOf('Own warning')).getByRole('button', { name: 'Capture next' })).toBeInTheDocument();
    expect(within(rowOf('Seed-filed warning')).queryByRole('button', { name: 'Capture next' })).toBeNull();
  });

  it('offers Capture next only on group metrics filed under the selected connection', async () => {
    renderDashboard();
    fireEvent.click(await screen.findByText(/2 related anomalies/));
    const affected = (await screen.findByText('Affected Metrics')).parentElement as HTMLElement;

    expect(within(affected).getAllByRole('button', { name: 'Capture next' })).toHaveLength(1);
  });
});
