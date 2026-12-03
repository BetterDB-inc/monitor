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
  window: { from: number; to: number };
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

function windowMedians(
  samples: VerifyMoveSample[],
  nodes: string[],
  observed: VerifyMoveSample[] = samples,
) {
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
    const heard = observed.filter((sample) => node in sample.pingP50Ms).length;
    const gone = observed.filter((sample) => sample.unlisted?.includes(node)).length;
    if (gone * 2 > heard + gone) unlisted.add(node);
  }
  return { nodeCpu, ping, unlisted };
}

const MINUTE_MS = 60_000;

export const PLACEMENT_VERIFY_MIN_SHARE = 0.5;
export const PLACEMENT_VERIFY_MIN_READS = 3;

function measuredMs(samples: VerifyMoveSample[], window: { from: number; to: number }): number {
  if (samples.length === 0) return 0;
  const ats = samples.map((sample) => sample.at);
  const first = Math.max(window.from, Math.min(...ats));
  const last = Math.min(window.to, Math.max(...ats));
  return Math.max(0, last - first);
}

function pingWorse(
  window: ReturnType<typeof windowMedians>,
  pingBefore: Record<string, number | null>,
  nodes: Iterable<string>,
  pingLimit: number,
): PlacementWorseNode[] {
  const worse: PlacementWorseNode[] = [];
  for (const node of nodes) {
    const now = window.ping[node];
    const before = pingBefore[node] ?? null;
    if (
      now !== null &&
      (now.failed || (now.ms > pingLimit && !(before !== null && before > pingLimit)))
    ) {
      worse.push({
        nodeId: node,
        rule: 'ping',
        value: now.ms,
        limit: pingLimit,
        ...(now.failed ? { failed: true } : {}),
      });
    }
  }
  return worse;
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
  const nodeRatioBefore = ratioTo(
    source === undefined ? 0 : (nodeBefore[source] ?? 0),
    medianBefore,
  );
  const projectedNodeRatio = ratioTo(
    source === undefined ? 0 : (projected[source] ?? 0),
    medianProjected,
  );
  const projectedDrop = nodeRatioBefore - projectedNodeRatio;
  const windowMs = input.window.to - input.window.from;
  const nodes = [...new Set([...primaries, ...sources, ...targets])];
  const covers = (reads: VerifyMoveSample[]) =>
    reads.length >= PLACEMENT_VERIFY_MIN_READS &&
    measuredMs(reads, input.window) >= PLACEMENT_VERIFY_MIN_SHARE * windowMs;
  const cpuOf = (sample: VerifyMoveSample, node: string) => node in sample.nodeCpu;
  const pingOf = (sample: VerifyMoveSample, node: string) => node in sample.pingP50Ms;
  const seenOf = (sample: VerifyMoveSample, node: string) =>
    pingOf(sample, node) || (sample.unlisted?.includes(node) ?? false);
  const cpuCovered = new Set(
    nodes.filter((node) => covers(samples.filter((sample) => cpuOf(sample, node)))),
  );
  const pingCovered = new Set(
    nodes.filter((node) => covers(samples.filter((sample) => pingOf(sample, node)))),
  );
  const seenCovered = new Set(
    nodes.filter((node) => covers(samples.filter((sample) => seenOf(sample, node)))),
  );
  const covered = samples.filter(
    (sample) =>
      [...cpuCovered].some((node) => cpuOf(sample, node)) ||
      [...seenCovered].some((node) => seenOf(sample, node)),
  );
  const spanMs = measuredMs(covered.length > 0 ? covered : samples, input.window);
  const windowMinutes = Math.round(spanMs / MINUTE_MS);
  const base = { projectedDrop, nodeRatioBefore, projectedNodeRatio, carried, windowMinutes };
  const unjudged = {
    ...base,
    verdict: 'inconclusive' as const,
    actualDrop: null,
    measuredNodeRatio: null,
    worse: [],
    reason: 'no_samples' as const,
  };

  if (source === undefined || covered.length === 0) return unjudged;

  const judged = samples.map((sample) => ({
    at: sample.at,
    nodeCpu: Object.fromEntries(
      Object.entries(sample.nodeCpu).filter(([node]) => cpuCovered.has(node)),
    ),
    pingP50Ms: Object.fromEntries(
      Object.entries(sample.pingP50Ms).filter(([node]) => pingCovered.has(node)),
    ),
  }));
  const observed = samples.map((sample) => ({
    at: sample.at,
    nodeCpu: {},
    pingP50Ms: Object.fromEntries(
      Object.entries(sample.pingP50Ms).filter(([node]) => seenCovered.has(node)),
    ),
    unlisted: sample.unlisted?.filter((node) => seenCovered.has(node)),
  }));
  const window = windowMedians(judged, nodes, observed);
  const inMove = new Set([...sources, ...targets]);
  if ([...inMove].some((node) => window.unlisted.has(node))) {
    return { ...unjudged, reason: 'node_unlisted' };
  }

  const pingLimit = Math.max(PLACEMENT_LATENCY_FLOOR_MS, settings.abortLatencyMs);
  const pinged = pingWorse(window, pingBefore, inMove, pingLimit);
  const measuredPrimaries = primaries.filter((node) => node in window.nodeCpu);
  const medianMeasured = median(measuredPrimaries.map((node) => window.nodeCpu[node]));
  const limit = settings.nodeCpuLimitUsecPerSecond;
  const overLimit: PlacementWorseNode[] = [];
  for (const node of targets) {
    const now = window.nodeCpu[node];
    const before = nodeBefore[node];
    if (now !== undefined && before !== undefined && now > limit && !(before > limit)) {
      overLimit.push({ nodeId: node, rule: 'node_cpu_limit', value: now, limit });
    }
  }

  if (measuredPrimaries.length < primaries.length || !(source in nodeBefore)) {
    const worse = [...overLimit, ...pinged];
    if (worse.length === 0) return unjudged;
    return { ...base, verdict: 'worse', actualDrop: null, measuredNodeRatio: null, worse };
  }

  const measuredNodeRatio = ratioTo(window.nodeCpu[source], medianMeasured);
  const actualDrop = nodeRatioBefore - measuredNodeRatio;
  const measured = { ...base, actualDrop, measuredNodeRatio };

  const worse: PlacementWorseNode[] = [];
  let unread = false;
  for (const node of targets) {
    const now = window.nodeCpu[node];
    const before = nodeBefore[node];
    if (now === undefined || before === undefined) {
      unread = true;
      continue;
    }
    worse.push(...overLimit.filter((each) => each.nodeId === node));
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
  worse.push(...pinged);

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
