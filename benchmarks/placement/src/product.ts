import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type {
  NodeSlotStats,
  ShardLoadSample,
  SlotLoadRate,
} from '../../../apps/api/src/cluster/shard-load';
export { ShardLoadTracker } from '../../../apps/api/src/cluster/shard-load';
export { resolveStalenessMs } from '../../../apps/api/src/prometheus/staleness';
export { isManagedProviderBuild } from '../../../apps/api/src/monitor/provider-detector';
export { isCloudModeValue } from '../../../apps/api/src/common/utils/cloud-mode';
export {
  type HashTagAdvice,
  type HashTagRead,
  describeHashTags,
  hashTagAdvice,
  hashTagsOfNames,
  hashTagsUnavailable,
} from '../../../proprietary/anomaly-detection/hash-tag-advisor';
export { judgeHotShards } from '../../../proprietary/anomaly-detection/hot-shard-detector';
export {
  HOT_KEY_SLOTS,
  type HotKeyRead,
  type HotKeyReader,
  hotKeysUnavailable,
  readSlotNames,
  sampleHotKeys,
} from '../../../proprietary/anomaly-detection/hot-shard-keys';
export {
  DEFAULT_REBALANCE_POLICY,
  type RebalancePlan,
  type RebalancePolicy,
  type RebalanceShard,
  type RebalanceVerdict,
  planRebalances,
} from '../../../proprietary/anomaly-detection/rebalance-planner';
export {
  type ConfirmedMove,
  type RebalanceRunResult,
  type RunReport,
  REBALANCE_FOLLOW_MS,
  REBALANCE_JOB_LISTING_GRACE_MS,
  jobNamesOf,
  recheckFailure,
  sameMoves,
} from '../../../proprietary/anomaly-detection/slot-rebalance-run';
export {
  type SlotMoveCall,
  type SlotMoveNode,
  type SlotMovePort,
  type SlotMovePrepared,
  PlacementRunner,
} from '../../../proprietary/placement/placement-runner';
export {
  PLACEMENT_BUDGET_WINDOW_MS,
  PLACEMENT_STEP_PAUSE_MS,
  slotsOf,
} from '../../../proprietary/placement/placement-steps';
export { SYSTEM_PLACEMENT_ACTOR } from '../../../proprietary/placement/placement-actor';
export {
  PLACEMENT_PROPOSE_EVERY_MS,
  PlacementProposer,
} from '../../../proprietary/placement/placement-proposer';
export { quarantinedShardIds } from '../../../proprietary/placement/placement-rollback';
export { nodeCpuBeforeOf } from '../../../proprietary/placement/placement-node-cpu';
export { staleClientsOf } from '../../../proprietary/placement/placement-redirects';
export {
  PLACEMENT_GUARD_PING_MS,
  pingBaselineFrom,
} from '../../../proprietary/placement/placement-guard';
export {
  type ExportBufferLimit,
  type PlacementExportFacts,
  PLACEMENT_EXPORT_OVERRUN_HOLD_MS,
  exportRateOf,
} from '../../../proprietary/placement/placement-export-buffer';
export { MemoryAdapter } from '../../../apps/api/src/storage/adapters/memory.adapter';
export { placementBalance } from '../../../proprietary/placement/placement-balance';
export { PlacementTriggers } from '../../../proprietary/placement/placement-trigger';
export { placementPrimaryFacts } from '../../../proprietary/placement/placement-primaries';
export {
  type PlacementGateFacts,
  type PlacementGateIncident,
  type PlacementGateSignal,
  type PlacementNodeMemory,
  PLACEMENT_EPOCH_WINDOW_MS,
  insideMaintenanceWindow,
  placementGate,
} from '../../../proprietary/placement/placement-gate';
export {
  type PlacementFactsPort,
  type PlacementNodeFacts,
  type PlacementNodeRead,
  PlacementEpochs,
  readPlacementGateFacts,
} from '../../../proprietary/placement/placement-facts';
export {
  type PlacementSupportFacts,
  isAclRefusal,
  judgePlacementSupport,
  managedPlacementProvider,
  migrateSlotsListed,
  moduleRefusalOf,
  modulesBlockingMigration,
} from '../../../proprietary/placement/placement-support';

const repoRoot = join(__dirname, '..', '..', '..');
const pinFile = join(__dirname, '..', 'product-pin.json');

export const PINNED_FILES = [
  'apps/api/src/cluster/shard-load.ts',
  'apps/api/src/common/utils/cloud-mode.ts',
  'apps/api/src/monitor/provider-detector.ts',
  'apps/api/src/prometheus/staleness.ts',
  'apps/api/src/storage/adapters/memory.adapter.ts',
  'proprietary/anomaly-detection/hash-tag-advisor.ts',
  'proprietary/anomaly-detection/hot-shard-detector.ts',
  'proprietary/anomaly-detection/hot-shard-keys.ts',
  'proprietary/anomaly-detection/rebalance-planner.ts',
  'proprietary/anomaly-detection/slot-rebalance-run.ts',
  'proprietary/placement/placement-actor.ts',
  'proprietary/placement/placement-balance.ts',
  'proprietary/placement/placement-export-buffer.ts',
  'proprietary/placement/placement-facts.ts',
  'proprietary/placement/placement-gate.ts',
  'proprietary/placement/placement-guard.ts',
  'proprietary/placement/placement-node-cpu.ts',
  'proprietary/placement/placement-primaries.ts',
  'proprietary/placement/placement-proposer.ts',
  'proprietary/placement/placement-redirects.ts',
  'proprietary/placement/placement-rollback.ts',
  'proprietary/placement/placement-runner.ts',
  'proprietary/placement/placement-steps.ts',
  'proprietary/placement/placement-support.ts',
  'proprietary/placement/placement-trigger.ts',
  'proprietary/placement/placement-verifier.ts',
  'proprietary/placement/placement.service.ts',
];

export interface ProductPin {
  commit: string;
  files: Record<string, string>;
}

function currentHashes(): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const file of PINNED_FILES) {
    hashes[file] = createHash('sha256')
      .update(readFileSync(join(repoRoot, file)))
      .digest('hex');
  }
  return hashes;
}

export function writePin(commit: string): ProductPin {
  const git = (args: string[]) =>
    execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
  const resolved = git(['rev-parse', '--verify', `${commit}^{commit}`]);
  const differing = git(['diff', '--name-only', resolved, '--', ...PINNED_FILES]);
  if (differing) {
    throw new Error(
      `the working tree differs from ${resolved.slice(0, 8)} in: ${differing.split('\n').join(', ')}`,
    );
  }
  const pin = { commit: resolved.slice(0, 8), files: currentHashes() };
  writeFileSync(pinFile, `${JSON.stringify(pin, null, 2)}\n`);
  return pin;
}

export function checkPin(): ProductPin {
  const pin = JSON.parse(readFileSync(pinFile, 'utf8')) as ProductPin;
  const hashes = currentHashes();
  const changed = PINNED_FILES.filter((file) => pin.files[file] !== hashes[file]);
  if (changed.length > 0) {
    throw new Error(
      `product files changed since ${pin.commit}: ${changed.join(', ')}. ` +
        'Check src/glue.ts against them, then run `pnpm bench pin <commit>`.',
    );
  }
  return pin;
}
