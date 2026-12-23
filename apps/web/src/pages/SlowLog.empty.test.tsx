import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { SlowLog } from './SlowLog';

const HINT = /The server's log is empty right now/;

const mockUsePolling = vi.fn();
vi.mock('../hooks/usePolling', () => ({ usePolling: (options: unknown) => mockUsePolling(options) }));
vi.mock('../hooks/useConnection', () => ({ useConnection: () => ({ currentConnection: { id: 'conn-1' } }) }));
vi.mock('../hooks/useCapabilities', () => ({
  useCapabilities: () => ({ hasCommandLog: true, hasSlowLog: true, capabilities: {}, reasons: {}, retryCapability: undefined }),
}));
vi.mock('../hooks/useStoredSlowLog', () => ({ useStoredSlowLog: () => ({ data: undefined }) }));
vi.mock('../hooks/useStoredCommandLog', () => ({
  COMMAND_LOG_PAGE_SIZE: 100,
  useStoredCommandLog: () => ({ data: undefined }),
}));
vi.mock('../hooks/useStoredCommandLogPatterns', () => ({ useStoredCommandLogPatterns: () => ({ data: undefined }) }));

function renderPage(liveData: unknown) {
  // Only the enabled live query answers; the others stay without data.
  mockUsePolling.mockImplementation(
    ({ enabled, queryKey }: { enabled?: boolean; queryKey?: readonly unknown[] }) => ({
      data: enabled === false || queryKey?.[0] === 'log-capture-summary' ? undefined : liveData,
    }),
  );
  render(
    <MemoryRouter>
      <SlowLog />
    </MemoryRouter>,
  );
}

describe('Slow Log empty live view', () => {
  beforeEach(() => {
    mockUsePolling.mockReset();
  });

  it('points to the stored entries once the server answered with an empty log', () => {
    renderPage([]);
    expect(screen.getByText(HINT)).toBeTruthy();
  });

  it('does not call the log empty while the request is pending or has failed', () => {
    renderPage(undefined);
    expect(screen.queryByText(HINT)).toBeNull();
    expect(screen.getByText('No command log entries')).toBeTruthy();
  });
});
