import type { PlacementAction, PlacementSettings, PlacementStep } from '@betterdb/shared';
import {
  PLACEMENT_LATENCY_FLOOR_MS,
  PLACEMENT_PING_TIMEOUT_MS,
  placementLatencyLimitMs,
} from '@betterdb/shared';
import type { PlacementNodeFacts } from './placement-facts';
import { median } from '../latency-regression/regression-detector';

export const PLACEMENT_GUARD_PING_MS = 1_000;
export const PLACEMENT_GUARD_TRIP_MS = 5_000;
export const PLACEMENT_GUARD_BASELINE_FACTOR = 3;
export const PLACEMENT_GUARD_RETRY_MAX_MS = 60_000;
export const PLACEMENT_GUARD_MAX_GAP_MS = 2_500;
export const PLACEMENT_GUARD_BLIND_LOG_MS = 60_000;
export const PLACEMENT_GUARD_LOOP_DELAY_MS = 100;
export const PLACEMENT_GUARD_BASELINE_ROUNDS = 3;

const KEPT_MS = 2 * PLACEMENT_GUARD_TRIP_MS;

export interface PlacementPingBaseline {
  nodeId: string;
  shardId: string;
  p50Ms: number | null;
}

export interface GuardedNode {
  nodeId: string;
  scope: 'source' | 'target';
  p50Ms: number | null;
}

interface PingSample {
  at: number;
  rttMs: number | null;
}

export function guardThresholdMs(
  settings: Pick<PlacementSettings, 'abortLatencyMs'>,
  baselineP50Ms: number | null,
): number {
  return Math.round(
    Math.min(
      PLACEMENT_PING_TIMEOUT_MS,
      Math.max(
        PLACEMENT_LATENCY_FLOOR_MS,
        settings.abortLatencyMs,
        PLACEMENT_GUARD_BASELINE_FACTOR * (baselineP50Ms ?? 0),
      ),
    ),
  );
}

export function loopLagLimitMs(settings: Pick<PlacementSettings, 'abortLatencyMs'>): number {
  return Math.min(PLACEMENT_GUARD_LOOP_DELAY_MS, placementLatencyLimitMs(settings) / 2);
}

export function measuredBaselineMs(samples: readonly number[]): number | undefined {
  return samples.length >= PLACEMENT_GUARD_BASELINE_ROUNDS ? median([...samples]) : undefined;
}

export function guardRetryMs(attempts: number): number {
  return Math.min(PLACEMENT_GUARD_TRIP_MS * 2 ** (attempts - 1), PLACEMENT_GUARD_RETRY_MAX_MS);
}

export function guardTripMessage(nodeId: string, thresholdMs: number): string {
  return `PING to node ${nodeId} took over ${Math.round(thresholdMs)} ms for ${PLACEMENT_GUARD_TRIP_MS / 1_000} seconds.`;
}

export function guardUnlistedMessage(nodeId: string): string {
  return `PING to node ${nodeId} failed for ${PLACEMENT_GUARD_TRIP_MS / 1_000} seconds: the node is no longer listed in the cluster.`;
}

const isBaseline = (row: unknown): row is PlacementPingBaseline => {
  const each = row as Partial<PlacementPingBaseline> | null;
  return (
    typeof each?.nodeId === 'string' &&
    typeof each.shardId === 'string' &&
    (each.p50Ms === null || typeof each.p50Ms === 'number')
  );
};

export function pingBaselineOf(loadBefore: unknown): PlacementPingBaseline[] {
  const pings = (loadBefore as { pings?: unknown } | null)?.pings;
  return Array.isArray(pings) ? pings.filter(isBaseline) : [];
}

export function monitorOfLoadBefore(loadBefore: unknown): string | null {
  const monitorId = (loadBefore as { monitorId?: unknown } | null)?.monitorId;
  return typeof monitorId === 'string' ? monitorId : null;
}

export function pingBaselineFrom(
  facts: {
    nodes: ReadonlyArray<Pick<PlacementNodeFacts['nodes'][number], 'id' | 'shardId'>>;
    pingP50Ms: PlacementNodeFacts['pingP50Ms'];
  } | null,
  shardIds: readonly string[],
): PlacementPingBaseline[] | undefined {
  if (!facts) return undefined;
  return facts.nodes
    .filter((node) => shardIds.includes(node.shardId))
    .map((node) => ({
      nodeId: node.id,
      shardId: node.shardId,
      p50Ms: facts.pingP50Ms[node.id] ?? null,
    }));
}

export function guardedNodes(
  action: Pick<PlacementAction, 'sourceShardId' | 'loadBefore'> &
    Partial<Pick<PlacementAction, 'kind'>>,
  step: Pick<PlacementStep, 'sourceNodeId' | 'targetNodeId'>,
): GuardedNode[] {
  const leaves = action.kind === 'rollback' ? step.sourceNodeId : null;
  const scopeOf = (shardId: string): GuardedNode['scope'] | null =>
    shardId === leaves
      ? null
      : shardId === action.sourceShardId || shardId === step.sourceNodeId
        ? 'source'
        : shardId === step.targetNodeId
          ? 'target'
          : null;
  const nodes = new Map<string, GuardedNode>();
  for (const { nodeId, shardId, p50Ms } of pingBaselineOf(action.loadBefore)) {
    const scope = scopeOf(shardId);
    if (scope) nodes.set(nodeId, { nodeId, scope, p50Ms });
  }
  const primaries: Array<[string, GuardedNode['scope']]> = [
    [step.sourceNodeId, 'source'],
    [step.targetNodeId, 'target'],
  ];
  for (const [nodeId, scope] of primaries) {
    if (nodeId !== leaves && !nodes.has(nodeId)) {
      nodes.set(nodeId, { nodeId, scope: scopeOf(nodeId) ?? scope, p50Ms: null });
    }
  }
  return [...nodes.values()];
}

export class PingWindow {
  private readonly samples = new Map<string, PingSample[]>();

  add(nodeId: string, at: number, rttMs: number | null): void {
    const kept = (this.samples.get(nodeId) ?? []).filter((sample) => at - sample.at <= KEPT_MS);
    kept.push({ at, rttMs });
    this.samples.set(nodeId, kept);
  }

  tripped(nodeId: string, thresholdMs: number, from = -Infinity): boolean {
    const samples = (this.samples.get(nodeId) ?? []).filter((sample) => sample.at >= from);
    const over = (sample: PingSample) => sample.rttMs === null || sample.rttMs > thresholdMs;
    const last = samples.at(-1);
    if (!last || !over(last)) return false;
    let start = samples.length - 1;
    while (
      start > 0 &&
      over(samples[start - 1]) &&
      samples[start].at - samples[start - 1].at <= PLACEMENT_GUARD_MAX_GAP_MS
    ) {
      start -= 1;
    }
    return last.at - samples[start].at >= PLACEMENT_GUARD_TRIP_MS;
  }

  keepOnly(nodeIds: readonly string[]): void {
    for (const nodeId of [...this.samples.keys()]) {
      if (!nodeIds.includes(nodeId)) this.samples.delete(nodeId);
    }
  }
}
