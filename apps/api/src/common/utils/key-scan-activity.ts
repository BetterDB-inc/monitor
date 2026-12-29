/**
 * Which servers this monitor is running a key scan on right now, by `run_id`.
 *
 * A key scan sends tens of thousands of commands in a few seconds. On a quiet
 * server that is many times the normal throughput, and anomaly detection would
 * report the monitor's own scan as a traffic spike on every collection. The
 * scan marks the server here and the detectors leave those samples out.
 */

/** INFO's instantaneous rates average the last second or two, so a scan still shows in them just after it ends. */
export const KEY_SCAN_SETTLE_MS = 5000;

const running = new Map<string, number>();
const endedAt = new Map<string, number>();

export function noteKeyScanStart(runId: string): void {
  running.set(runId, (running.get(runId) ?? 0) + 1);
}

export function noteKeyScanEnd(runId: string, now: number = Date.now()): void {
  const left = (running.get(runId) ?? 1) - 1;
  if (left > 0) {
    running.set(runId, left);
    return;
  }
  running.delete(runId);
  endedAt.set(runId, now);
  for (const [id, at] of endedAt) {
    if (now - at > KEY_SCAN_SETTLE_MS) endedAt.delete(id);
  }
}

export function keyScanAffects(runId: string | undefined, now: number = Date.now()): boolean {
  if (!runId) return false;
  if (running.has(runId)) return true;
  const ended = endedAt.get(runId);
  return ended !== undefined && now - ended <= KEY_SCAN_SETTLE_MS;
}

export function resetKeyScanActivity(): void {
  running.clear();
  endedAt.clear();
}
