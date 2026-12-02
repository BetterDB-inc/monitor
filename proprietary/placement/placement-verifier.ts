import type {
  PlacementCarried,
  PlacementSettings,
  PlacementVerdict,
  PlacementWorseNode,
} from '@betterdb/shared';
import { median } from '../latency-regression/regression-detector';
import { PLACEMENT_LATENCY_FLOOR_MS } from './placement-gate';
import { PLACEMENT_GUARD_PING_TIMEOUT_MS } from './placement-guard';

export const PLACEMENT_CLUSTER_MOVED_SHARE = 0.3;

export interface VerifyMoveSample {
  at: number;
  nodeCpu: Record<string, number>;
  pingP50Ms: Record<string, number | null>;
  unlisted?: readonly string[];
}

export interface VerifiedMove {
  stepIndex: number;
  sourceNodeId: string;
  targetNodeId: string;
  slotCpu: number;
  slotCpuNow: number | null;
}

export interface VerifyMoveInput {
  nodeBefore: Record<string, number>;
  pingBefore: Record<string, number | null>;
  moved: VerifiedMove[];
  samples: VerifyMoveSample[];
  settings: PlacementSettings;
}

export function nodeCpuRate(
  before: { at: number; cpuSec: number },
  after: { at: number; cpuSec: number },
): number | null {
  const elapsedMs = after.at - before.at;
  const usedSec = after.cpuSec - before.cpuSec;
  if (elapsedMs <= 0 || usedSec < 0) return null;
  return (usedSec * 1_000_000) / (elapsedMs / 1_000);
}

const ratioTo = (value: number, of: number) => (of > 0 ? value / of : 0);

function windowMedians(samples: VerifyMoveSample[], nodes: string[]) {
  const nodeCpu: Record<string, number> = {};
  const ping: Record<string, { ms: number; failed: boolean } | null> = {};
  const unlisted = new Set<string>();
  for (const node of nodes) {
    const cpu = samples
      .map((sample) => sample.nodeCpu[node])
      .filter((value): value is number => value !== undefined);
    if (cpu.length > 0) nodeCpu[node] = median(cpu);
    const rtt = samples
      .filter((sample) => node in sample.pingP50Ms)
      .map((sample) => sample.pingP50Ms[node]);
    const failed = rtt.filter((value) => value === null).length;
    ping[node] =
      rtt.length === 0
        ? null
        : {
            ms: median(rtt.map((value) => value ?? PLACEMENT_GUARD_PING_TIMEOUT_MS)),
            failed: failed * 2 > rtt.length,
          };
    const gone = samples.filter((sample) => sample.unlisted?.includes(node)).length;
    if (gone * 2 > rtt.length + gone) unlisted.add(node);
  }
  return { nodeCpu, ping, unlisted };
}

export function verifyMove(input: VerifyMoveInput): PlacementVerdict {
  const { nodeBefore, pingBefore, moved, samples, settings } = input;
  const primaries = Object.keys(nodeBefore);
  const sources = [...new Set(moved.map((move) => move.sourceNodeId))];
  const targets = [...new Set(moved.map((move) => move.targetNodeId))];
  const source = sources[0];
  const carried: PlacementCarried[] = moved.map((move) => ({
    stepIndex: move.stepIndex,
    slotCpuBefore: move.slotCpu,
    slotCpuNow: move.slotCpuNow,
  }));

  const projected = { ...nodeBefore };
  for (const move of moved) {
    projected[move.sourceNodeId] = (projected[move.sourceNodeId] ?? 0) - move.slotCpu;
    projected[move.targetNodeId] = (projected[move.targetNodeId] ?? 0) + move.slotCpu;
  }
  const medianBefore = median(primaries.map((node) => nodeBefore[node]));
  const medianProjected = median(primaries.map((node) => projected[node]));
  const nodeRatioBefore = ratioTo(nodeBefore[source] ?? 0, medianBefore);
  const projectedNodeRatio = ratioTo(projected[source] ?? 0, medianProjected);
  const projectedDrop = nodeRatioBefore - projectedNodeRatio;
  const base = { projectedDrop, nodeRatioBefore, projectedNodeRatio, carried };

  if (samples.length === 0 || source === undefined || !(source in nodeBefore)) {
    return {
      ...base,
      verdict: 'inconclusive',
      actualDrop: 0,
      measuredNodeRatio: 0,
      worse: [],
      reason: 'no_samples',
    };
  }

  const window = windowMedians(samples, [...new Set([...primaries, ...sources, ...targets])]);
  const measuredPrimaries = primaries.filter((node) => node in window.nodeCpu);
  const medianMeasured = median(measuredPrimaries.map((node) => window.nodeCpu[node]));
  const measuredNodeRatio = ratioTo(window.nodeCpu[source] ?? 0, medianMeasured);
  const actualDrop = nodeRatioBefore - measuredNodeRatio;
  const measured = { ...base, actualDrop, measuredNodeRatio };

  if (measuredPrimaries.length === 0 || !(source in window.nodeCpu)) {
    return { ...measured, verdict: 'inconclusive', worse: [], reason: 'no_samples' };
  }

  const inMove = new Set([...sources, ...targets]);
  if ([...inMove].some((node) => window.unlisted.has(node))) {
    return { ...measured, verdict: 'inconclusive', worse: [], reason: 'node_unlisted' };
  }

  const worse: PlacementWorseNode[] = [];
  const limit = settings.nodeCpuLimitUsecPerSecond;
  let unread = false;
  for (const node of targets) {
    const now = window.nodeCpu[node];
    const before = nodeBefore[node];
    if (now === undefined || before === undefined) {
      unread = true;
      continue;
    }
    if (now > limit && !(before > limit)) {
      worse.push({ nodeId: node, rule: 'node_cpu_limit', value: now, limit });
    }
    const ratioNow = ratioTo(now, medianMeasured);
    if (
      ratioNow > settings.triggerRatio &&
      !(ratioTo(before, medianBefore) > settings.triggerRatio)
    ) {
      worse.push({
        nodeId: node,
        rule: 'trigger_ratio',
        value: ratioNow,
        limit: settings.triggerRatio,
      });
    }
  }
  const pingLimit = Math.max(PLACEMENT_LATENCY_FLOOR_MS, settings.abortLatencyMs);
  for (const node of inMove) {
    const now = window.ping[node];
    const before = pingBefore[node] ?? null;
    if (now !== null && now.ms > pingLimit && !(before !== null && before > pingLimit)) {
      worse.push({
        nodeId: node,
        rule: 'ping',
        value: now.ms,
        limit: pingLimit,
        ...(now.failed ? { failed: true } : {}),
      });
    }
  }

  if (worse.length > 0) return { ...measured, verdict: 'worse', worse };
  if (unread) return { ...measured, verdict: 'inconclusive', worse: [], reason: 'no_samples' };

  const outside = measuredPrimaries.filter((node) => !inMove.has(node));
  const reference = outside.length > 0 ? outside : measuredPrimaries;
  const referenceProjected = median(reference.map((node) => projected[node]));
  const referenceMeasured = median(reference.map((node) => window.nodeCpu[node]));
  const movedCpu = moved.reduce((sum, move) => sum + move.slotCpu, 0);
  if (
    Math.abs(referenceMeasured - referenceProjected) >
    PLACEMENT_CLUSTER_MOVED_SHARE * Math.max(referenceProjected, movedCpu)
  ) {
    return { ...measured, verdict: 'inconclusive', worse: [], reason: 'cluster_moved' };
  }

  const ineffective = actualDrop < settings.verifyTolerance * projectedDrop;
  return { ...measured, verdict: ineffective ? 'ineffective' : 'pass', worse };
}
