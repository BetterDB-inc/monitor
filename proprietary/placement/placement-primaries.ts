import type { DiscoveredNode } from '@app/cluster/cluster-discovery.service';
import { mapWithLimit } from '../anomaly-detection/bounded-map';
import { shardServerFromInfo } from '../anomaly-detection/rebalance-planner';
import {
  migrateSlotsListed,
  modulesBlockingMigration,
  type PlacementPrimaryRead,
} from './placement-support';

const PLACEMENT_READ_CONCURRENCY = 4;

export type PrimaryInfo = Record<string, Record<string, string> | undefined>;

export interface PlacementPrimaryReader {
  info(nodeId: string): Promise<PrimaryInfo | undefined>;
  migrateSlotsInfo(nodeId: string): Promise<unknown>;
  modules(nodeId: string): Promise<string>;
}

export function placementPrimaryFacts(
  address: string,
  info: PrimaryInfo | undefined,
  migrateSlotsCommand: boolean | null,
  blockingModules?: string[] | null,
): PlacementPrimaryRead {
  return {
    address,
    server: (info && shardServerFromInfo(info)) ?? null,
    migrateSlotsCommand,
    ...(blockingModules !== undefined ? { modulesBlockingMigration: blockingModules } : {}),
    serverInfo: info?.server,
  };
}

export function readPlacementPrimaryFacts(
  nodes: readonly DiscoveredNode[],
  reader: PlacementPrimaryReader,
): Promise<PlacementPrimaryRead[]> {
  // Every primary is part of the cluster the refusal topology is compared
  // to. A health change must not drop one from that list. A zero-slot primary
  // is read only while it is healthy: it can receive a move, and a down one
  // cannot. A replica cannot receive a move.
  const primaries = nodes.filter((node) => node.role === 'master');
  return mapWithLimit(primaries, PLACEMENT_READ_CONCURRENCY, async (node) => {
    if (node.slots.length === 0 && node.state !== 'healthy') {
      return {
        address: node.address,
        server: null,
        migrateSlotsCommand: null,
        ownsNoSlots: true,
      };
    }
    if (node.slots.length === 0) {
      const blockingModules = await reader
        .modules(node.id)
        .then(modulesBlockingMigration, () => null);
      return {
        address: node.address,
        server: null,
        migrateSlotsCommand: null,
        modulesBlockingMigration: blockingModules,
        ownsNoSlots: true,
      };
    }
    const [info, migrateSlotsCommand, blockingModules] = await Promise.all([
      reader.info(node.id),
      reader.migrateSlotsInfo(node.id).then(migrateSlotsListed, () => null),
      reader.modules(node.id).then(modulesBlockingMigration, () => null),
    ]);
    return placementPrimaryFacts(node.address, info, migrateSlotsCommand, blockingModules);
  });
}
