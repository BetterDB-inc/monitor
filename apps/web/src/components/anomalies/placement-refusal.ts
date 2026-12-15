import type { PlacementBlocker } from '@betterdb/shared';
import { ApiError } from '../../api/client';
import type { RebalanceExecutionBlocker } from '../../types/anomaly';
import { REBALANCE_BLOCKED } from './anomaly-display';

export interface Refusal {
  message: string;
  waitedFor?: string;
}

export function refusalOf(err: unknown, reasons: Readonly<Record<string, string>>): Refusal {
  if (!(err instanceof ApiError)) {
    return { message: err instanceof Error ? err.message : String(err) };
  }
  const payload = (err.payload ?? {}) as {
    reason?: string;
    blockedBy?: string;
    message?: string;
    blockers?: PlacementBlocker[];
  };
  if (payload.blockers?.length) {
    const waitedFor = payload.blockers.map((blocker) => blocker.detail).join(' ');
    return { message: `Waits for: ${waitedFor}`, waitedFor };
  }
  return {
    message:
      (payload.reason === 'not_proposed' && payload.message) ||
      (payload.reason && reasons[payload.reason]) ||
      (payload.blockedBy && REBALANCE_BLOCKED[payload.blockedBy as RebalanceExecutionBlocker]) ||
      payload.message ||
      err.message,
  };
}
