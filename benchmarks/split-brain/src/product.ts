import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type { ClusterNode } from '../../../apps/api/src/common/types/metrics.types';
export { MetricsParser } from '../../../apps/api/src/database/parsers/metrics.parser';
export {
  detectDuplicatePrimaries,
} from '../../../proprietary/anomaly-detection/duplicate-primary-detector';
export {
  type DivergenceGroup,
  type DivergenceKind,
  type OpenDivergence,
  type TrackedDisagreement,
  confirmedDisagreements,
  groupDivergences,
  migrationTouchesSlots,
  settleOpenDivergences,
} from '../../../proprietary/anomaly-detection/topology-divergence';
export {
  type DivergenceRoundResult,
  TOPOLOGY_DIVERGENCE_DEFAULTS,
  TOPOLOGY_DIVERGENCE_MAX_MIGRATION_CHECKS,
  TOPOLOGY_DIVERGENCE_MAX_OBSERVERS,
  TOPOLOGY_DIVERGENCE_MEMBERSHIP_MIN_AGE_MS,
  TopologyDivergenceMonitor,
} from '../../../proprietary/anomaly-detection/topology-divergence-monitor';
export {
  type MembershipSide,
  type PartialMembership,
  PARTIAL_MEMBERSHIP_MIN_AGE_MS,
  inheritedPartialMemberships,
  membershipSides,
  partialMembershipNodeId,
  partiallyKnownNodes,
  renamedPartialMemberships,
  unclaimedByPartialMembership,
} from '../../../proprietary/anomaly-detection/partial-membership';
export {
  divergenceSeverity,
  outranksSeverity,
} from '../../../proprietary/anomaly-detection/topology-divergence-report';

const repoRoot = join(__dirname, '..', '..', '..');
const pinFile = join(__dirname, '..', 'product-pin.json');

export const PINNED_FILES = [
  'proprietary/anomaly-detection/topology-divergence.ts',
  'proprietary/anomaly-detection/topology-divergence-monitor.ts',
  'proprietary/anomaly-detection/topology-observers.ts',
  'proprietary/anomaly-detection/topology-divergence-report.ts',
  'proprietary/anomaly-detection/partial-membership.ts',
  'proprietary/anomaly-detection/topology-targets.ts',
  'proprietary/anomaly-detection/duplicate-primary-detector.ts',
  'proprietary/anomaly-detection/types.ts',
  'proprietary/anomaly-detection/anomaly.service.ts',
  'apps/api/src/cluster/cluster-metrics.service.ts',
  'apps/api/src/common/types/metrics.types.ts',
  'apps/api/src/database/parsers/metrics.parser.ts',
  'apps/api/src/database/parsers/info.parser.ts',
  'apps/api/src/metrics/commandstats-parser.ts',
];

export interface ProductPin {
  commit: string;
  files: Record<string, string>;
}

export interface ProductStamp {
  commit: string;
  files: string;
}

export function pinStamp(pin: ProductPin): ProductStamp {
  const listed = Object.entries(pin.files)
    .map(([file, hash]) => `${file} ${hash}`)
    .join('\n');
  return { commit: pin.commit, files: createHash('sha256').update(listed).digest('hex').slice(0, 16) };
}

function currentHashes(): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const file of PINNED_FILES) {
    hashes[file] = createHash('sha256').update(readFileSync(join(repoRoot, file))).digest('hex');
  }
  return hashes;
}

export function writePin(commit: string): ProductPin {
  const git = (args: string[]) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
  const resolved = git(['rev-parse', '--verify', `${commit}^{commit}`]);
  const differing = git(['diff', '--name-only', resolved, '--', ...PINNED_FILES]);
  if (differing) {
    throw new Error(`the working tree differs from ${resolved.slice(0, 8)} in: ${differing.split('\n').join(', ')}`);
  }
  const pin = { commit: resolved.slice(0, 8), files: currentHashes() };
  writeFileSync(pinFile, `${JSON.stringify(pin, null, 2)}\n`);
  return pin;
}

export const RESULTS_PIN_FILE = 'product-pin.json';

function readPin(file: string): ProductPin {
  return JSON.parse(readFileSync(file, 'utf8')) as ProductPin;
}

export function writeResultsPin(outDir: string, pin: ProductPin): void {
  writeFileSync(join(outDir, RESULTS_PIN_FILE), `${JSON.stringify(pin, null, 2)}\n`);
}

export function resultsPin(resultsDir: string): ProductPin {
  const file = join(resultsDir, RESULTS_PIN_FILE);
  return existsSync(file) ? readPin(file) : assertPinned();
}

export function assertPinned(): ProductPin {
  const pin = readPin(pinFile);
  const now = currentHashes();
  const changed = PINNED_FILES.filter((file) => pin.files[file] !== now[file]);
  if (changed.length > 0) {
    throw new Error(
      `product files differ from pinned commit ${pin.commit}: ${changed.join(', ')}. ` +
        'Re-run the cross-check tests, then `bench pin <commit>`.',
    );
  }
  return pin;
}
