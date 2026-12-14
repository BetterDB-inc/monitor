import type {
  ClusterDiscoveryService,
  DiscoveredNode,
} from '@app/cluster/cluster-discovery.service';
import { InfoParser } from '@app/database/parsers/info.parser';
import { withTimeout } from '@app/common/utils/with-timeout';

export interface ScalePrimaryNode {
  nodeId: string;
  shardId: string;
  address: string;
  slotCount: number;
  // The slot ranges, in a form that does not depend on the order discovery returned.
  slotsKey: string;
  // The cluster flags it `fail`. It is not sampled, even when INFO answers.
  failed: boolean;
}

type InfoSections = Record<string, Record<string, string> | undefined>;

/**
 * How the collector reads the primaries of a cluster. The first version dials each
 * node from the monitor; agent and OpenEverest connections will read a primary
 * through its own member connection instead.
 */
export interface ScaleNodeReader {
  // The slot-owning primaries, or null when the topology could not be read.
  primaries(clusterId: string): Promise<ScalePrimaryNode[] | null>;
  // INFO of one primary, or null when it did not answer.
  info(clusterId: string, node: ScalePrimaryNode): Promise<InfoSections | null>;
}

export const SCALE_INFO_TIMEOUT_MS = 5_000;

// Sorted range text, so the same ownership reads the same when discovery reorders it.
export function slotsKeyOf(slots: readonly number[][]): string {
  return slots
    .map((range) => range.join('-'))
    .sort()
    .join('+');
}

export function slotCountOf(slots: readonly number[][]): number {
  return slots.reduce(
    (sum, range) =>
      sum + (range.length >= 2 ? range[1] - range[0] + 1 : range.length === 1 ? 1 : 0),
    0,
  );
}

// A failed primary that still owns slots stays in the list: its slots still count
// toward the shard count, and it is not sampled, so the minute is uncovered and the
// evaluation pauses instead of seeing one shard fewer. After a failover the old primary
// owns no slots and drops out on its slot count.
export function slotOwningPrimaries(nodes: readonly DiscoveredNode[]): ScalePrimaryNode[] {
  return nodes
    .filter((node) => node.role === 'master')
    .map((node) => ({
      nodeId: node.id,
      shardId: node.shardId ?? node.id,
      address: node.address.split('@')[0],
      slotCount: slotCountOf(node.slots),
      slotsKey: slotsKeyOf(node.slots),
      failed: node.state === 'failed',
    }))
    .filter((node) => node.slotCount > 0);
}

/** Reads each primary over a node client the monitor dials itself. */
export class DialingNodeReader implements ScaleNodeReader {
  constructor(private readonly discovery: ClusterDiscoveryService) {}

  async primaries(clusterId: string): Promise<ScalePrimaryNode[] | null> {
    try {
      const nodes = await withTimeout(
        this.discovery.discoverNodes(clusterId),
        SCALE_INFO_TIMEOUT_MS,
      );
      return slotOwningPrimaries(nodes);
    } catch {
      return null;
    }
  }

  async info(clusterId: string, node: ScalePrimaryNode): Promise<InfoSections | null> {
    const timedOut = 'reading INFO on the primary timed out';
    let client: Awaited<ReturnType<ClusterDiscoveryService['getNodeConnection']>> | undefined;
    let abandoned = false;
    const reading = (async () => {
      client = await this.discovery.getNodeConnection(node.nodeId, clusterId);
      if (abandoned) throw new Error(timedOut);
      // The default sections hold server, clients, memory, stats and cpu. Several
      // section names in one INFO need Redis 7, and the series covers older servers.
      return client.info();
    })();
    try {
      const raw = await withTimeout(reading, SCALE_INFO_TIMEOUT_MS, timedOut);
      return InfoParser.parse(raw) as InfoSections;
    } catch (error) {
      if (error instanceof Error && error.message === timedOut) {
        abandoned = true;
        if (client) this.discovery.evictNodeClient(client);
      }
      return null;
    }
  }
}
