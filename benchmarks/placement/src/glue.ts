import type { PlacementSettings } from '@betterdb/shared';
import {
  DEFAULT_REBALANCE_POLICY,
  HOT_KEY_SLOTS,
  type HashTagAdvice,
  type HashTagRead,
  type HotKeyRead,
  type HotKeyReader,
  type PlacementRunner,
  type PlacementSupportFacts,
  type RebalancePlan,
  type RebalancePolicy,
  type RebalanceShard,
  type ShardLoadSample,
  type ShardLoadTracker,
  hashTagAdvice,
  hashTagsOfNames,
  hashTagsUnavailable,
  hotKeysUnavailable,
  isAclRefusal,
  isCloudModeValue,
  isManagedProviderBuild,
  managedPlacementProvider,
  migrateSlotsListed,
  moduleRefusalOf,
  modulesBlockingMigration,
  placementPrimaryFacts,
  readSlotNames,
  sampleHotKeys,
  slotsOf,
} from './product';

export interface PrimaryReply {
  address: string;
  info: Record<string, Record<string, string> | undefined> | null;
  commandInfo: unknown;
  /** The INFO modules reply, or null when it could not be read. */
  modules: string | null;
}

export interface InstallFacts {
  host: string;
  clusterEnabled: boolean;
  perNodeConnections: boolean;
  dialsDataNodes: boolean;
  slotStatsTopN: number;
  slotStatsCommand: boolean;
  primaries: readonly PrimaryReply[];
  rebalanceRefusal: string | null;
  env: Record<string, string | undefined>;
  signIn: boolean;
  enterprise: boolean;
}

export function rebalanceShards(
  sample: ShardLoadSample,
  hot: ReadonlySet<string>,
): RebalanceShard[] {
  return sample.shards.map((shard) => ({
    shardId: shard.nodeId,
    nodeAddr: shard.address,
    cpuUsecPerSecond: shard.cpuUsecPerSecond,
    slotCount: shard.slotCount,
    state: 'healthy',
    hot: hot.has(shard.nodeId),
  }));
}

export function supportFacts(install: InstallFacts): PlacementSupportFacts {
  const primaries =
    install.clusterEnabled && install.dialsDataNodes
      ? install.primaries.map((reply) =>
          placementPrimaryFacts(
            reply.address,
            reply.info ?? undefined,
            migrateSlotsListed(reply.commandInfo),
            reply.modules === null ? null : modulesBlockingMigration(reply.modules),
          ),
        )
      : null;
  const managedBuild = primaries?.find((primary) => isManagedProviderBuild(primary.serverInfo));
  return {
    clusterEnabled: install.clusterEnabled,
    clusterUnread: false,
    managedProvider: managedPlacementProvider(install.host, managedBuild?.serverInfo),
    clusterWideView: !install.perNodeConnections,
    slotStats: install.slotStatsTopN > 0 && install.slotStatsCommand,
    dialsDataNodes: install.dialsDataNodes,
    primaries,
    aclDenied: install.rebalanceRefusal !== null && isAclRefusal(install.rebalanceRefusal),
    moduleRefused:
      install.rebalanceRefusal === null ? null : moduleRefusalOf(install.rebalanceRefusal),
    slotMigrationFlag: String(install.env.BETTERDB_SLOT_MIGRATION) === 'true',
    memoryStorage: String(install.env.STORAGE_TYPE ?? 'memory') === 'memory',
    signIn: install.signIn,
    cloud: isCloudModeValue(install.env.CLOUD_MODE),
    autoFlag: String(install.env.BETTERDB_PLACEMENT_AUTO) === 'true',
    autoEntitled: install.enterprise,
  };
}

export interface HotShardRead {
  keys: HotKeyRead;
  hashTags: HashTagRead;
}

export async function readHotShardKeys(
  client: HotKeyReader,
  topSlots: readonly number[],
): Promise<HotShardRead> {
  const slots = topSlots.slice(0, HOT_KEY_SLOTS);
  const unavailable = (note: string): HotShardRead => ({
    keys: hotKeysUnavailable(note),
    hashTags: hashTagsUnavailable(note),
  });
  let hashTags: HashTagRead | undefined;
  try {
    const read = await readSlotNames(client, slots);
    if (read.note !== undefined) return unavailable(read.note);
    hashTags = hashTagsOfNames(read.names);
    return { keys: await sampleHotKeys(client, slots, read.names), hashTags };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const failed = unavailable(`reading the keys from the hot primary failed: ${reason}`);
    return hashTags ? { ...failed, hashTags } : failed;
  }
}

export function hotShardAdvice(
  tracker: ShardLoadTracker,
  shardId: string,
  read: HotShardRead,
): HashTagAdvice {
  return hashTagAdvice(read.hashTags, tracker.slotsOf(shardId), tracker.medianKeyCount());
}

export async function churnSlots(
  runner: PlacementRunner,
  seedId: string,
  moves: RebalancePlan['moves'],
  settings: PlacementSettings,
  now: number,
): Promise<{ cooldown: number; noReturn: number }> {
  const { cooldown, noReturn } = await runner.cooldownOf(seedId, settings, now);
  const counted = { cooldown: 0, noReturn: 0 };
  for (const move of moves) {
    for (const slot of slotsOf(move.ranges)) {
      if (cooldown.has(slot)) counted.cooldown += 1;
      else if (noReturn.get(slot)?.has(move.targetShardId)) counted.noReturn += 1;
    }
  }
  return counted;
}

export function rebalancePolicyOf(settings: PlacementSettings, jobsUsed = 0): RebalancePolicy {
  return {
    ...DEFAULT_REBALANCE_POLICY,
    nodeCpuLimitUsecPerSecond: settings.nodeCpuLimitUsecPerSecond,
    resolveRatio: settings.resolveRatio,
    excludedShardIds: settings.excludedShardIds,
    excludedSlots: settings.excludedSlots,
    maxTargets: Math.max(
      1,
      Math.min(DEFAULT_REBALANCE_POLICY.maxTargets, settings.maxMigrationsPerHour - jobsUsed),
    ),
  };
}
