import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { CapturedLogType, LogCaptureLogSummary, LogCaptureSummary } from '@betterdb/shared';
import { LOG_CAPTURE_MAX_LEN_PARAMETER } from '@betterdb/shared';
import { SlowLog } from './SlowLog';

interface PollingOptions {
  queryKey?: readonly unknown[];
  fetcher: (signal: AbortSignal) => unknown;
}

const mocks = vi.hoisted(() => ({ usePolling: vi.fn(), getSummary: vi.fn(), hasCommandLog: true }));
vi.mock('../hooks/usePolling', () => ({ usePolling: (options: unknown) => mocks.usePolling(options) }));
vi.mock('../api/log-capture', () => ({ logCaptureApi: { getSummary: mocks.getSummary } }));
vi.mock('../hooks/useConnection', () => ({ useConnection: () => ({ currentConnection: { id: 'conn-1' } }) }));
vi.mock('../hooks/useCapabilities', () => ({
  useCapabilities: () => ({
    hasCommandLog: mocks.hasCommandLog,
    hasSlowLog: true,
    capabilities: {},
    reasons: {},
    retryCapability: undefined,
  }),
}));
vi.mock('../hooks/useStoredSlowLog', () => ({ useStoredSlowLog: () => ({ data: undefined }) }));
vi.mock('../hooks/useStoredCommandLog', () => ({
  COMMAND_LOG_PAGE_SIZE: 100,
  useStoredCommandLog: () => ({ data: undefined }),
}));
vi.mock('../hooks/useStoredCommandLogPatterns', () => ({ useStoredCommandLogPatterns: () => ({ data: undefined }) }));

function log(logType: CapturedLogType, missingEntries: number): LogCaptureLogSummary {
  return {
    logType,
    missingEntries,
    gapCount: 1,
    lastGapAt: 1_800_000_000_000,
    dominantCause: 'server_evicted',
    missingByCause: { server_evicted: missingEntries, fetch_limit: 0, monitor_offline: 0 },
    configParameter: LOG_CAPTURE_MAX_LEN_PARAMETER[logType],
    currentMaxLen: 128,
    recommendedMaxLen: 1024,
    peakEvictedArrivals: 400,
    peakUnreadArrivals: 0,
    burstExceedsRecommendation: false,
  };
}

function renderPage(path: string, logs: LogCaptureLogSummary[]) {
  const summary: LogCaptureSummary = {
    connectionId: 'conn-1',
    windowMs: 24 * 60 * 60 * 1000,
    since: 0,
    until: null,
    computedAt: 0,
    totalMissingEntries: 0,
    maxFetchPerPoll: 1024,
    logs,
  };
  mocks.usePolling.mockImplementation(({ queryKey }: PollingOptions) => ({
    data: queryKey?.[0] === 'log-capture-summary' ? summary : undefined,
  }));
  render(
    <MemoryRouter initialEntries={[path]}>
      <SlowLog />
    </MemoryRouter>,
  );
}

const COMMAND_LOGS = [
  log('commandlog-slow', 272),
  log('commandlog-large-request', 31),
  log('commandlog-large-reply', 7),
];

describe('Slow Log capture gap advisory', () => {
  beforeEach(() => {
    mocks.usePolling.mockReset();
    mocks.getSummary.mockReset();
    mocks.hasCommandLog = true;
  });

  it.each([
    ['/slowlog', '272 command log (slow) entries'],
    ['/slowlog?tab=large-request', '31 command log (large request) entries'],
    ['/slowlog?tab=large-reply', '7 command log (large reply) entries'],
  ])('shows one advisory, for the log of the open tab (%s)', (path, title) => {
    renderPage(path, COMMAND_LOGS);
    expect(screen.getAllByTestId('log-capture-gap-advisory')).toHaveLength(1);
    expect(screen.getByText(`${title} were never captured in the last 24 hours`)).toBeInTheDocument();
  });

  it('shows the slow log advisory on a server without COMMANDLOG', () => {
    mocks.hasCommandLog = false;
    renderPage('/slowlog', [log('slowlog', 272)]);
    expect(screen.getByText('272 slow log entries were never captured in the last 24 hours')).toBeInTheDocument();
  });

  it('asks for the picked time range', () => {
    const summaryQuery = () =>
      mocks.usePolling.mock.calls
        .map(([options]) => options as PollingOptions)
        .find((options) => options.queryKey?.[0] === 'log-capture-summary');
    const signal = new AbortController().signal;

    renderPage('/slowlog?start=1700000000000&end=1700003600000', []);
    summaryQuery()?.fetcher(signal);
    expect(mocks.getSummary).toHaveBeenCalledWith(signal, { startTime: 1700000000000, endTime: 1700003600000 });
    expect(summaryQuery()?.queryKey).toEqual(['log-capture-summary', 'conn-1', 1700000000000, 1700003600000]);
  });
});
