import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { getInstances } = vi.hoisted(() => ({ getInstances: vi.fn() }));

vi.mock('../../hooks/useConnection', () => ({
  useConnection: () => ({ currentConnection: { id: 'c1' } }),
}));
vi.mock('../../api/aiObservability', () => ({
  aiObservabilityApi: { getInstances, getHistory: vi.fn(async () => []) },
}));

import { AiCacheMemory } from '../AiCacheMemory';

const show = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AiCacheMemory />
    </QueryClientProvider>,
  );

const NONE_FOUND = 'No BetterDB AI caches or memory stores found on this connection';
const NOT_READ = 'The AI caches and memory stores on this connection could not be read';

describe('AiCacheMemory', () => {
  beforeEach(() => vi.clearAllMocks());

  it('says that none were found when the registry is empty', async () => {
    getInstances.mockResolvedValue({ instances: [] });
    show();
    expect(await screen.findByText(NONE_FOUND)).toBeTruthy();
    expect(screen.queryByText(NOT_READ)).toBeNull();
  });

  it('says that the registry could not be read, and why', async () => {
    getInstances.mockResolvedValue({ instances: [], unread: 'Command timed out' });
    show();
    expect(await screen.findByText(NOT_READ)).toBeTruthy();
    expect(screen.getByText(/Command timed out/)).toBeTruthy();
    expect(screen.queryByText(NONE_FOUND)).toBeNull();
  });
});
