import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { metricsApi } from '../api/metrics';
import { Latency } from './Latency';

const mockUsePolling = vi.fn();
vi.mock('../hooks/usePolling', () => ({ usePolling: (options: unknown) => mockUsePolling(options) }));
vi.mock('../hooks/useConnection', () => ({ useConnection: () => ({ currentConnection: { id: 'conn-1' } }) }));
vi.mock('../hooks/useLatencyHistory', () => ({ useLatencyHistory: () => ({ data: [], isLoading: false, error: null }) }));
vi.mock('../hooks/useLatencyDoctor', () => ({ useLatencyDoctor: () => ({ data: undefined, isLoading: false }) }));
vi.mock('../hooks/useStoredLatency', () => ({
  useStoredLatencySnapshots: () => ({ data: undefined }),
  useStoredLatencyHistograms: () => ({ data: undefined }),
}));

describe('Latency event units', () => {
  beforeEach(() => {
    mockUsePolling.mockReset();
  });

  it('shows LATENCY LATEST values as milliseconds', () => {
    // LATENCY LATEST reports milliseconds: 35 is 35 ms, 2500 is 2.5 s.
    mockUsePolling.mockImplementation(({ fetcher }: { fetcher: unknown }) => ({
      data:
        fetcher === metricsApi.getLatencyLatest
          ? [
              { eventName: 'command', latency: 35, timestamp: 1_796_978_949 },
              { eventName: 'fork', latency: 2500, timestamp: 1_796_978_937 },
            ]
          : null,
    }));

    render(
      <MemoryRouter>
        <Latency />
      </MemoryRouter>,
    );

    expect(screen.getByText('35.00ms')).toBeTruthy();
    expect(screen.getByText('2.50s')).toBeTruthy();
    expect(screen.queryByText('35µs')).toBeNull();
  });
});
