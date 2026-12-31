import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AiInstance } from '@betterdb/shared';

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

  describe('heartbeat', () => {
    const withInstance = (instance: Partial<AiInstance>) =>
      getInstances.mockResolvedValue({
        instances: [
          {
            instance: {
              field: 'faq',
              kind: 'semantic_cache',
              name: 'faq',
              version: '1.0.0',
              capabilities: [],
              alive: false,
              heartbeat: 'expired',
              ...instance,
            },
            latest: null,
          },
        ],
      });

    it('shows a live heartbeat as live', async () => {
      withInstance({ alive: true, heartbeat: 'alive', lastHeartbeat: new Date().toISOString() });
      show();
      expect((await screen.findByText(/live · v1\.0\.0/)).getAttribute('title')).toBe('Heartbeat live');
    });

    it('shows an expired heartbeat as stale', async () => {
      withInstance({});
      show();
      expect((await screen.findByText(/stale · v1\.0\.0/)).getAttribute('title')).toBe('No recent heartbeat');
    });

    it.each([
      ['live', { alive: true, heartbeat: 'alive' as const }],
      ['stale', {}],
    ])('shows no heartbeat detail when %s', async (label, instance) => {
      withInstance(instance);
      show();
      await screen.findByText(new RegExp(`${label} · v1\\.0\\.0`));
      // The status is in the pill and its title only: no line under it.
      expect(screen.queryByText(/Heartbeat|heartbeat/)).toBeNull();
    });

    it('shows a heartbeat it could not read as unknown, with the reason and the last one seen in view', async () => {
      withInstance({
        heartbeat: 'unknown',
        heartbeatUnread: 'it is on cluster node 10.0.0.3:6379, which this connection cannot reach',
        lastSeenHeartbeat: new Date(Date.now() - 120_000).toISOString(),
      });
      show();
      const status = await screen.findByText(/unknown · v1\.0\.0/);
      expect(screen.queryByText(/stale/)).toBeNull();
      const detail =
        'Heartbeat could not be read: it is on cluster node 10.0.0.3:6379, which this connection cannot reach. Last heartbeat 2m ago.';
      expect(screen.getByText(detail)).toBeTruthy();
      expect(status.getAttribute('title')).toBe(detail);
    });

    it('says when it holds no last heartbeat for the one it cannot read', async () => {
      withInstance({ heartbeat: 'unknown', heartbeatUnread: 'Command timed out' });
      show();
      expect(
        await screen.findByText('Heartbeat could not be read: Command timed out. Last heartbeat not known.'),
      ).toBeTruthy();
    });

    it('does not end a reason that has its own period with two', async () => {
      withInstance({ heartbeat: 'unknown', heartbeatUnread: 'Connection is closed.' });
      show();
      expect(
        await screen.findByText('Heartbeat could not be read: Connection is closed. Last heartbeat not known.'),
      ).toBeTruthy();
    });

    it('does not put a heartbeat written by a clock ahead in the future', async () => {
      withInstance({
        heartbeat: 'unknown',
        heartbeatUnread: 'Command timed out',
        lastSeenHeartbeat: new Date(Date.now() + 5_000).toISOString(),
      });
      show();
      expect(
        await screen.findByText('Heartbeat could not be read: Command timed out. Last heartbeat 0s ago.'),
      ).toBeTruthy();
    });

    it('falls back to alive from an API that sends no heartbeat state', async () => {
      withInstance({ alive: true, heartbeat: undefined });
      show();
      expect((await screen.findByText(/live · v1\.0\.0/)).getAttribute('title')).toBe('Heartbeat live');
    });

    it('falls back to stale from an API that sends no heartbeat state and not alive', async () => {
      withInstance({ alive: false, heartbeat: undefined });
      show();
      expect((await screen.findByText(/stale · v1\.0\.0/)).getAttribute('title')).toBe('No recent heartbeat');
    });
  });
});
