import { PLACEMENT_NODE_CPU_KEEP_MS } from '@betterdb/shared';
import { nodeCpuRate } from './placement-verifier';

export const NODE_CPU_KEEP_MS = PLACEMENT_NODE_CPU_KEEP_MS;

export interface NodeCpuRead {
  at: number;
  cpuSecByNode: Record<string, number>;
  atByNode: Record<string, number>;
}

export interface NodeCpuSample {
  at: number;
  nodeCpu: Record<string, number>;
}

export class NodeCpuHistory {
  private reads: NodeCpuRead[] = [];

  get size(): number {
    return this.reads.length;
  }

  add(
    at: number,
    cpuSecByNode: Record<string, number>,
    atByNode: Record<string, number> = {},
  ): void {
    const last = this.reads[this.reads.length - 1];
    if (last && at <= last.at) return;
    this.reads.push({ at, cpuSecByNode: { ...cpuSecByNode }, atByNode: { ...atByNode } });
    const keepFrom = at - NODE_CPU_KEEP_MS;
    const stale = this.reads.findIndex((read) => read.at >= keepFrom);
    if (stale > 0) this.reads.splice(0, stale);
  }

  rate(fromMs: number, toMs: number): Record<string, number> {
    const previous = new Map<string, { at: number; cpuSec: number }>();
    const spent = new Map<string, { at: number; cpuSec: number }>();
    for (const read of this.within(fromMs, toMs)) {
      for (const [node, cpuSec] of Object.entries(read.cpuSecByNode)) {
        const at = read.atByNode[node] ?? read.at;
        const before = previous.get(node);
        previous.set(node, { at, cpuSec });
        if (!before || nodeCpuRate(before, { at, cpuSec }) === null) continue;
        const sum = spent.get(node) ?? { at: 0, cpuSec: 0 };
        sum.at += at - before.at;
        sum.cpuSec += cpuSec - before.cpuSec;
        spent.set(node, sum);
      }
    }
    const rates: Record<string, number> = {};
    for (const [node, sum] of spent) {
      const rate = nodeCpuRate({ at: 0, cpuSec: 0 }, sum);
      if (rate !== null) rates[node] = rate;
    }
    return rates;
  }

  samples(fromMs: number, toMs: number): NodeCpuSample[] {
    const previous = new Map<string, { at: number; cpuSec: number }>();
    const samples: NodeCpuSample[] = [];
    for (const read of this.within(fromMs, toMs)) {
      const nodeCpu: Record<string, number> = {};
      for (const [node, cpuSec] of Object.entries(read.cpuSecByNode)) {
        const at = read.atByNode[node] ?? read.at;
        const before = previous.get(node);
        const rate = before ? nodeCpuRate(before, { at, cpuSec }) : null;
        if (rate !== null) nodeCpu[node] = rate;
        previous.set(node, { at, cpuSec });
      }
      if (Object.keys(nodeCpu).length > 0) samples.push({ at: read.at, nodeCpu });
    }
    return samples;
  }

  private within(fromMs: number, toMs: number): NodeCpuRead[] {
    return this.reads.filter((read) => read.at >= fromMs && read.at <= toMs);
  }
}

export function nodeCpuBeforeOf(loadBefore: unknown): Record<string, number> {
  const stored = (loadBefore as { nodeCpu?: unknown } | null)?.nodeCpu;
  if (typeof stored !== 'object' || stored === null) return {};
  return Object.fromEntries(
    Object.entries(stored).filter(
      (entry): entry is [string, number] =>
        typeof entry[1] === 'number' && Number.isFinite(entry[1]),
    ),
  );
}
