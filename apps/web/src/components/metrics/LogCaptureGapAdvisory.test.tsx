import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { LogCaptureLogSummary, LogCaptureSummary } from '@betterdb/shared';
import { LogCaptureGapAdvisory, UnviewableLogGapAdvisories } from './LogCaptureGapAdvisory';

function log(overrides: Partial<LogCaptureLogSummary> = {}): LogCaptureLogSummary {
  return {
    logType: 'slowlog',
    missingEntries: 1240,
    gapCount: 3,
    lastGapAt: 1_800_000_000_000,
    dominantCause: 'server_evicted',
    missingByCause: { server_evicted: 1240, fetch_limit: 0, monitor_offline: 0 },
    configParameter: 'slowlog-max-len',
    currentMaxLen: 128,
    recommendedMaxLen: 1024,
    peakEvictedArrivals: 300,
    peakUnreadArrivals: 0,
    burstExceedsRecommendation: false,
    ...overrides,
  };
}

function summary(logs: LogCaptureLogSummary[]): LogCaptureSummary {
  return {
    connectionId: 'conn-1',
    windowMs: 24 * 60 * 60 * 1000,
    since: 0,
    until: null,
    computedAt: 0,
    totalMissingEntries: logs.reduce((sum, entry) => sum + entry.missingEntries, 0),
    maxFetchPerPoll: 1024,
    logs,
  };
}

describe('LogCaptureGapAdvisory', () => {
  it('renders nothing without data, for another log, or when nothing was lost', () => {
    const { container, rerender } = render(<LogCaptureGapAdvisory summary={undefined} logType="slowlog" />);
    expect(container).toBeEmptyDOMElement();

    rerender(<LogCaptureGapAdvisory summary={summary([log()])} logType="commandlog-slow" />);
    expect(container).toBeEmptyDOMElement();

    rerender(
      <LogCaptureGapAdvisory
        summary={summary([log({ missingEntries: 0, gapCount: 0, dominantCause: null, lastGapAt: null })])}
        logType="slowlog"
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('explains server eviction and gives the exact CONFIG SET to run', () => {
    render(<LogCaptureGapAdvisory summary={summary([log()])} logType="slowlog" />);
    expect(screen.getByText('1,240 slow log entries were never captured in the last 24 hours')).toBeInTheDocument();
    expect(screen.getByText(/Up to 300 entries were logged between two polls/)).toBeInTheDocument();
    expect(screen.getByText('CONFIG SET slowlog-max-len 1024')).toBeInTheDocument();
    expect(screen.getByText(/ElastiCache and MemoryDB, change it in the parameter group/)).toBeInTheDocument();
    expect(screen.getByText(/Redis Cloud, CONFIG SET works but the allowed range is 128-1024/)).toBeInTheDocument();
    expect(screen.getByText(/3 gaps/)).toBeInTheDocument();
  });

  it('says the setting already covers the burst when there is no recommendation', () => {
    render(
      <LogCaptureGapAdvisory
        summary={summary([log({ recommendedMaxLen: null, currentMaxLen: 4096 })])}
        logType="slowlog"
      />,
    );
    expect(screen.getByText(/Up to 300 entries were logged between two polls/)).toBeInTheDocument();
    expect(screen.getByText(/The current setting \(4,096\) already covers the largest burst/)).toBeInTheDocument();
    expect(screen.queryByText(/CONFIG SET/)).not.toBeInTheDocument();
  });

  it('points at the logging threshold when the per-poll read limit was the cause', () => {
    render(
      <LogCaptureGapAdvisory
        summary={summary([
          log({
            logType: 'commandlog-large-reply',
            configParameter: 'commandlog-large-reply-max-len',
            dominantCause: 'fetch_limit',
            missingByCause: { server_evicted: 0, fetch_limit: 1240, monitor_offline: 0 },
            peakUnreadArrivals: 2264,
          }),
        ])}
        logType="commandlog-large-reply"
      />,
    );
    expect(screen.getByText(/command log \(large reply\) entries were never captured/)).toBeInTheDocument();
    expect(screen.getByText('commandlog-reply-larger-than')).toBeInTheDocument();
    expect(screen.getByText(/more than BetterDB reads in one poll/)).toBeInTheDocument();
  });

  it('does not blame the read limit or the server when a smaller burst was not read', () => {
    render(
      <LogCaptureGapAdvisory
        summary={summary([
          log({
            missingEntries: 172,
            missingByCause: { server_evicted: 0, fetch_limit: 172, monitor_offline: 0 },
            peakEvictedArrivals: 0,
            peakUnreadArrivals: 300,
            recommendedMaxLen: null,
          }),
        ])}
        logType="slowlog"
      />,
    );
    expect(screen.getByText(/failed or fell behind/)).toBeInTheDocument();
    expect(screen.queryByText(/more than BetterDB reads in one poll/)).not.toBeInTheDocument();
    expect(screen.queryByText(/CONFIG SET/)).not.toBeInTheDocument();
  });

  it('names the selected time range when the summary covers one', () => {
    render(<LogCaptureGapAdvisory summary={{ ...summary([log()]), until: 1_800_000_000_000 }} logType="slowlog" />);
    expect(screen.getByText('1,240 slow log entries were never captured in the selected time range')).toBeInTheDocument();
  });

  it('does not ask for a server change when BetterDB itself was offline', () => {
    render(
      <LogCaptureGapAdvisory
        summary={summary([
          log({
            missingEntries: 1,
            gapCount: 1,
            dominantCause: 'monitor_offline',
            missingByCause: { server_evicted: 0, fetch_limit: 0, monitor_offline: 1 },
          }),
        ])}
        logType="slowlog"
      />,
    );
    expect(screen.getByText('1 slow log entry was never captured in the last 24 hours')).toBeInTheDocument();
    expect(screen.getByText(/No server change is needed/)).toBeInTheDocument();
  });

  it('breaks the total down by cause when more than one cause contributed', () => {
    render(
      <LogCaptureGapAdvisory
        summary={summary([
          log({ missingByCause: { server_evicted: 1000, fetch_limit: 0, monitor_offline: 240 } }),
        ])}
        logType="slowlog"
      />,
    );
    expect(screen.getByText('1,000 overwritten by the server')).toBeInTheDocument();
    expect(screen.getByText('240 while BetterDB was not polling')).toBeInTheDocument();
  });

  it('tells Redis Cloud users to stay at 1024 when the recommendation is higher', () => {
    render(
      <LogCaptureGapAdvisory summary={summary([log({ recommendedMaxLen: 4096 })])} logType="slowlog" />,
    );
    expect(screen.getByText(/use 1024 there and raise the threshold instead/)).toBeInTheDocument();
  });

  it('still recommends CONFIG SET and withholds the reassurance when an outage is mixed in', () => {
    render(
      <LogCaptureGapAdvisory
        summary={summary([
          log({ missingByCause: { server_evicted: 1000, fetch_limit: 0, monitor_offline: 240 } }),
        ])}
        logType="slowlog"
      />,
    );
    expect(screen.getByText('CONFIG SET slowlog-max-len 1024')).toBeInTheDocument();
    expect(screen.getByText(/overwritten while BetterDB was not polling/)).toBeInTheDocument();
    expect(screen.queryByText(/No server change is needed/)).not.toBeInTheDocument();
  });

  it('shows both remedies when eviction and the read limit both contributed', () => {
    render(
      <LogCaptureGapAdvisory
        summary={summary([
          log({
            missingByCause: { server_evicted: 1000, fetch_limit: 240, monitor_offline: 0 },
            peakUnreadArrivals: 1264,
          }),
        ])}
        logType="slowlog"
      />,
    );
    expect(screen.getByText('CONFIG SET slowlog-max-len 1024')).toBeInTheDocument();
    expect(screen.getByText('slowlog-log-slower-than')).toBeInTheDocument();
    expect(screen.getByText(/more than BetterDB reads in one poll/)).toBeInTheDocument();
  });

  it('says a burst exceeds every recommendation instead of claiming the setting covers it', () => {
    render(
      <LogCaptureGapAdvisory
        summary={summary([
          log({
            currentMaxLen: 8192,
            recommendedMaxLen: null,
            peakEvictedArrivals: 12_000,
            burstExceedsRecommendation: true,
          }),
        ])}
        logType="slowlog"
      />,
    );
    expect(screen.getByText(/Bursts of up to 12,000 entries/)).toBeInTheDocument();
    expect(screen.getByText('slowlog-log-slower-than')).toBeInTheDocument();
    expect(screen.queryByText(/already covers the largest burst/)).not.toBeInTheDocument();
  });

  it('lists gaps for logs the page cannot show', () => {
    const logs = [
      log({ logType: 'slowlog', missingEntries: 0, gapCount: 0, dominantCause: null, lastGapAt: null }),
      log({
        logType: 'commandlog-large-reply',
        configParameter: 'commandlog-large-reply-max-len',
        missingEntries: 7,
      }),
    ];
    render(<UnviewableLogGapAdvisories summary={summary(logs)} viewableLogTypes={['slowlog']} />);
    expect(screen.getByText(/7 command log \(large reply\) entries were never captured/)).toBeInTheDocument();
  });

  it('does not repeat advisories for logs the page can show', () => {
    const { container } = render(
      <UnviewableLogGapAdvisories summary={summary([log()])} viewableLogTypes={['slowlog']} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
