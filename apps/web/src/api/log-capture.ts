import { fetchApi } from './client';
import type { LogCaptureSummary } from '@betterdb/shared';

export const logCaptureApi = {
  /** Totals for the last 24 hours, or for `range` (epoch ms) when one is given. */
  getSummary: (signal?: AbortSignal, range?: { startTime: number; endTime: number }) =>
    fetchApi<LogCaptureSummary>(
      range
        ? `/log-capture/summary?startTime=${range.startTime}&endTime=${range.endTime}`
        : '/log-capture/summary?windowHours=24',
      { signal },
    ),
};
