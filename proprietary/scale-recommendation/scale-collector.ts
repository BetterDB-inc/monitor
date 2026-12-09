import type { ClusterNodeLoadSample } from '@betterdb/shared';
import {
  cpuBusyOf,
  evictedPerSecOf,
  readScaleNode,
  type ScaleNodeReading,
} from './scale-node-load';
import type { ScalePinnedSlots } from './scale-evaluator';
import type { ScaleNodeReader } from './scale-node-reader';

export interface ScaleCollectResult {
  // Null when the topology could not be read: the tick is lost, not partial.
  primaryCount: number | null;
  samples: ClusterNodeLoadSample[];
  // Primaries that did not answer INFO this tick.
  missing: string[];
}

/**
 * Reads INFO on every slot-owning primary of a cluster and turns it into one sample row
 * per primary. The CPU and eviction rates are deltas against the previous reading of the
 * same node, kept here in memory, so the first tick after a start has no CPU reading.
 */
export class ScaleCollector {
  private readonly previous = new Map<string, Map<string, ScaleNodeReading>>();
  // Slot ownership of the last discovery that answered, as node id and slot ranges.
  private readonly ownership = new Map<string, string>();

  constructor(
    private readonly reader: ScaleNodeReader,
    private readonly clock: () => number = () => Date.now(),
  ) {}

  async collect(
    clusterId: string,
    timestamp: number,
    slotCpuOf: (nodeId: string) => number | null,
    // The slot identities and share measured together in this minute.
    pinnedOf: (nodeId: string) => ScalePinnedSlots | null = () => null,
  ): Promise<ScaleCollectResult> {
    const primaries = await this.reader.primaries(clusterId);
    if (primaries === null) return { primaryCount: null, samples: [], missing: [] };
    this.ownership.set(
      clusterId,
      primaries
        .map((node) => `${node.nodeId}:${node.slotsKey}`)
        .sort()
        .join(','),
    );
    const earlier = this.previous.get(clusterId) ?? new Map<string, ScaleNodeReading>();
    const kept = new Map<string, ScaleNodeReading>();
    const missing: string[] = [];
    const samples: ClusterNodeLoadSample[] = [];
    await Promise.all(
      primaries.map(async (node) => {
        // A primary the cluster flags `fail` counts as not answered for this minute.
        const sections = node.failed ? null : await this.reader.info(clusterId, node);
        if (!sections) {
          missing.push(node.address);
          const last = earlier.get(node.nodeId);
          if (last) kept.set(node.nodeId, last);
          return;
        }
        const reading = readScaleNode(sections, this.clock());
        const before = earlier.get(node.nodeId) ?? null;
        const cpu = cpuBusyOf(before, reading);
        kept.set(node.nodeId, reading);
        const pinned = pinnedOf(node.nodeId);
        samples.push({
          clusterId,
          nodeId: node.nodeId,
          shardId: node.shardId,
          address: node.address,
          timestamp,
          primaryCount: primaries.length,
          cpuBusy: cpu.cpuBusy,
          cpuSource: cpu.cpuSource,
          usedMemory: reading.usedMemory,
          maxmemory: reading.maxmemory,
          maxmemoryPolicy: reading.maxmemoryPolicy,
          evictedPerSec: evictedPerSecOf(before, reading),
          opsPerSec: reading.opsPerSec,
          connectedClients: reading.connectedClients,
          ioThreadsActive: reading.ioThreadsActive,
          eventLoopBusy: reading.eventLoopBusy,
          slotCpuUsecPerSec: slotCpuOf(node.nodeId),
          pinnedSlotShare: pinned?.share ?? null,
          ...(pinned ? { pinnedSlots: pinned.slots } : {}),
          slotCount: node.slotCount,
        });
      }),
    );
    this.previous.set(clusterId, kept);
    samples.sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));
    return { primaryCount: primaries.length, samples, missing };
  }

  // The slot ownership last discovered for the cluster. Empty until a discovery answers.
  ownershipOf(clusterId: string): string {
    return this.ownership.get(clusterId) ?? '';
  }

  forget(clusterId: string): void {
    this.previous.delete(clusterId);
    this.ownership.delete(clusterId);
  }

  clusters(): string[] {
    return [...this.previous.keys()];
  }
}
