import type { PlacementSettings } from '@betterdb/shared';
import { PLACEMENT_LATENCY_FLOOR_MS } from './placement-gate';

export const PLACEMENT_GUARD_PING_MS = 1_000;
export const PLACEMENT_GUARD_PING_TIMEOUT_MS = 900;
export const PLACEMENT_GUARD_TRIP_MS = 5_000;
export const PLACEMENT_GUARD_BASELINE_FACTOR = 3;

const KEPT_MS = 2 * PLACEMENT_GUARD_TRIP_MS;

interface PingSample {
  at: number;
  rttMs: number | null;
}

export function guardThresholdMs(
  settings: Pick<PlacementSettings, 'abortLatencyMs'>,
  baselineP50Ms: number | null,
): number {
  return Math.max(
    PLACEMENT_LATENCY_FLOOR_MS,
    settings.abortLatencyMs,
    PLACEMENT_GUARD_BASELINE_FACTOR * (baselineP50Ms ?? 0),
  );
}

export class PingWindow {
  private readonly samples = new Map<string, PingSample[]>();

  add(nodeId: string, at: number, rttMs: number | null): void {
    const kept = (this.samples.get(nodeId) ?? []).filter((sample) => at - sample.at <= KEPT_MS);
    kept.push({ at, rttMs });
    this.samples.set(nodeId, kept);
  }

  tripped(nodeId: string, thresholdMs: number, now: number): boolean {
    const samples = this.samples.get(nodeId) ?? [];
    const over = (sample: PingSample) => sample.rttMs === null || sample.rttMs > thresholdMs;
    const recent = samples.filter((sample) => now - sample.at <= PLACEMENT_GUARD_TRIP_MS);
    if (recent.length === 0 || !recent.every(over)) return false;
    let start = samples.length;
    while (start > 0 && over(samples[start - 1])) start -= 1;
    const streakStart = samples[start];
    return streakStart !== undefined && now - streakStart.at >= PLACEMENT_GUARD_TRIP_MS;
  }

  keepOnly(nodeIds: readonly string[]): void {
    for (const nodeId of [...this.samples.keys()]) {
      if (!nodeIds.includes(nodeId)) this.samples.delete(nodeId);
    }
  }
}
