import type {
  PlacementMode,
  PlacementModeSupport,
  PlacementSupport,
  PlacementSupportIssue,
  PlacementSupportReason,
} from '@betterdb/shared';
import {
  isManagedProviderBuild,
  matchByHost,
  readProviderOverride,
  type Provider,
} from '@app/monitor/provider-detector';
import { atomicMigration, type ShardServer } from '../anomaly-detection/rebalance-planner';

export interface PlacementPrimaryFacts {
  address: string;
  server: ShardServer | null;
  migrateSlotsCommand: boolean | null;
  modulesBlockingMigration?: string[] | null;
  // A primary that owns no slots and whose INFO modules failed. It is left
  // out as a move target. It does not block the cluster and does not keep a
  // module refusal.
  modulesUnreadable?: boolean;
  // A primary that owns no slots, healthy or down. A healthy one can be a move
  // target, so its modules are checked. A down one is not read. Neither keeps
  // a module refusal. Server and CLUSTER MIGRATESLOTS are read only on the
  // primaries that own slots.
  ownsNoSlots?: boolean;
}

export interface PlacementSupportFacts {
  clusterEnabled: boolean;
  clusterUnread: boolean;
  managedProvider: string | null;
  clusterWideView: boolean;
  slotStats: boolean;
  dialsDataNodes: boolean;
  primaries: PlacementPrimaryFacts[] | null;
  aclDenied: boolean;
  moduleRefused?: string | null;
  slotMigrationFlag: boolean;
  memoryStorage: boolean;
  signIn: boolean;
  cloud: boolean;
  autoFlag: boolean;
  autoEntitled: boolean;
}

const READ_ONLY: readonly PlacementSupportReason[] = [
  'not_connected',
  'not_cluster',
  'per_node_connections',
  'slot_stats_off',
  'not_dialed',
];

const RUN_BLOCKERS: readonly PlacementSupportReason[] = [
  ...READ_ONLY,
  'provider_managed',
  'server_version',
  'copy_only',
  'command_unavailable',
  'module_unsupported',
  'acl',
  'flag_off',
  'memory_storage',
];

const BLOCKERS: Record<PlacementMode, readonly PlacementSupportReason[]> = {
  observe: [],
  recommend: READ_ONLY,
  approve: RUN_BLOCKERS,
  auto: [...RUN_BLOCKERS, 'no_sign_in', 'tier', 'auto_flag_off'],
};

const CLOUD_BLOCKERS: Record<PlacementMode, readonly PlacementSupportReason[]> = {
  ...BLOCKERS,
  approve: [...RUN_BLOCKERS, 'no_sign_in'],
};

const PROVIDER_NAMES: Partial<Record<Provider, string>> = {
  'aws-elasticache': 'AWS ElastiCache',
  'aws-memorydb': 'AWS MemoryDB',
  'gcp-memorystore': 'Google Memorystore',
  'redis-cloud': 'Redis Cloud',
  upstash: 'Upstash',
};

const PLACEMENT_HOST_SUFFIXES: ReadonlyArray<[string, string]> = [
  ['.redis.cache.windows.net', 'Azure Cache for Redis'],
  ['.aivencloud.com', 'Aiven'],
];

export function managedPlacementProvider(
  host: string | undefined,
  server: Record<string, string | undefined> | undefined,
): string | null {
  const override = readProviderOverride();
  if (override) return PROVIDER_NAMES[override] ?? null;
  const fromHost = matchByHost(host);
  const hostName = fromHost ? PROVIDER_NAMES[fromHost] : undefined;
  if (hostName) return hostName;
  const lower = host?.toLowerCase() ?? '';
  const extra = PLACEMENT_HOST_SUFFIXES.find(([suffix]) => lower.endsWith(suffix));
  if (extra) return extra[1];
  return isManagedProviderBuild(server) ? 'Redis Cloud' : null;
}

export function migrateSlotsListed(reply: unknown): boolean {
  return Array.isArray(reply) && reply.length > 0 && Array.isArray(reply[0]) && reply[0].length > 0;
}

const ATOMIC_SLOT_MIGRATION_OPTION = 'handle-atomic-slot-migration';

/** Names of the modules in an INFO modules reply that do not declare atomic slot migration support. */
export function modulesBlockingMigration(raw: string): string[] {
  return raw.split(/\r?\n/).flatMap((line) => {
    if (!line.startsWith('module:')) return [];
    const name = /(?:^module:|,)name=([^,]*)/.exec(line)?.[1];
    const options = /,options=\[([^\]]*)\]/.exec(line)?.[1]?.split('|') ?? [];
    return name && !options.includes(ATOMIC_SLOT_MIGRATION_OPTION) ? [name] : [];
  });
}

export interface PlacementPrimaryRead extends PlacementPrimaryFacts {
  serverInfo?: Record<string, string | undefined>;
}

const listed = (addresses: readonly string[]) => addresses.join(', ');

function versionedPrimaries(
  primaries: readonly PlacementPrimaryFacts[] | null,
): readonly PlacementPrimaryFacts[] | null {
  return primaries?.filter((primary) => primary.ownsNoSlots !== true) ?? null;
}

function serverIssue(primaries: readonly PlacementPrimaryFacts[] | null): PlacementSupportIssue | null {
  const checked = versionedPrimaries(primaries);
  if (checked === null || checked.length === 0) {
    return {
      reason: 'server_version',
      detail: 'The server versions of the primaries could not be read.',
      unread: true,
    };
  }
  const unread = checked.filter((primary) => primary.server === null);
  if (unread.length > 0) {
    const unreadDetail = `The server version could not be read on ${listed(unread.map((p) => p.address))}.`;
    const old = checked.filter(
      (primary) =>
        primary.server !== null &&
        (primary.server.dbType !== 'valkey' || atomicMigration(primary.server) !== true),
    );
    if (old.length === 0) return { reason: 'server_version', detail: unreadDetail, unread: true };
    return {
      reason: 'server_version',
      detail: `${behindDetail(old)} ${unreadDetail}`,
    };
  }
  const servers = checked.map((primary) => primary.server as ShardServer);
  const atomic = servers.map((server) => atomicMigration(server));
  const allRedis = servers.every((server) => server.dbType === 'redis');
  if (allRedis && atomic.every((able) => able === true)) {
    return {
      reason: 'copy_only',
      detail: 'Redis 8.4+ slot migration is shown as commands to copy; BetterDB does not run it.',
    };
  }
  const behind = checked.filter(
    (primary, index) => primary.server?.dbType !== 'valkey' || atomic[index] !== true,
  );
  if (behind.length > 0) {
    return { reason: 'server_version', detail: behindDetail(behind) };
  }
  return null;
}

function behindDetail(behind: readonly PlacementPrimaryFacts[]): string {
  return `Slot moves need Valkey 9.0 or later on every primary: ${listed(
    behind.map((p) => `${p.address} runs ${p.server?.dbType} ${p.server?.version}`),
  )}.`;
}

function commandIssue(primaries: readonly PlacementPrimaryFacts[] | null): PlacementSupportIssue | null {
  const checked = versionedPrimaries(primaries);
  if (checked === null) return null;
  const missing = checked.filter((primary) => primary.migrateSlotsCommand !== true);
  if (missing.length === 0) return null;
  return {
    reason: 'command_unavailable',
    detail: `CLUSTER MIGRATESLOTS is renamed, disabled or could not be checked on ${listed(
      missing.map((p) => p.address),
    )}.`,
    ...(missing.every((primary) => primary.migrateSlotsCommand === null) ? { unread: true } : {}),
  };
}

function moduleIssue(
  primaries: readonly PlacementPrimaryFacts[] | null,
  refused: string | null | undefined,
): PlacementSupportIssue | null {
  const blocking = (primaries ?? []).filter(
    (primary) => (primary.modulesBlockingMigration?.length ?? 0) > 0,
  );
  if (blocking.length > 0) {
    return {
      reason: 'module_unsupported',
      detail: `CLUSTER MIGRATESLOTS refuses while a module that does not declare atomic slot migration support is loaded: ${blocking
        .map((primary) => `${primary.address} loads ${primary.modulesBlockingMigration?.join(', ')}`)
        .join('; ')}.`,
    };
  }
  if (refused) {
    return {
      reason: 'module_unsupported',
      detail: `CLUSTER MIGRATESLOTS was refused because the module ${refused} does not support atomic slot migration.`,
    };
  }
  // A failed read on a primary that owns no slots is modulesUnreadable, not
  // null: that primary is left out as a target and is not an unread reason.
  const unread = (primaries ?? []).filter(
    (primary) => primary.modulesBlockingMigration === null && primary.modulesUnreadable !== true,
  );
  if (unread.length === 0) return null;
  return {
    reason: 'module_unsupported',
    detail: `Whether the loaded modules support atomic slot migration could not be read on ${listed(
      unread.map((p) => p.address),
    )}.`,
    unread: true,
  };
}

function issuesOf(facts: PlacementSupportFacts): PlacementSupportIssue[] {
  if (facts.clusterUnread) {
    return [
      {
        reason: 'not_cluster',
        detail: 'Whether this server runs in cluster mode could not be read (INFO cluster failed).',
        unread: true,
      },
    ];
  }
  if (!facts.clusterEnabled) {
    return [{ reason: 'not_cluster', detail: 'Slot placement needs cluster mode.' }];
  }
  const issues: PlacementSupportIssue[] = [];
  if (facts.managedProvider) {
    issues.push({
      reason: 'provider_managed',
      provider: facts.managedProvider,
      detail: `Managed by ${facts.managedProvider}: slot moves go through the provider's resharding.`,
    });
  }
  if (!facts.clusterWideView) {
    issues.push({
      reason: 'per_node_connections',
      detail: 'The cluster nodes are registered one by one, so no connection sees the whole cluster.',
    });
  }
  if (!facts.slotStats) {
    issues.push({
      reason: 'slot_stats_off',
      detail: 'Per-slot load is not collected (CLUSTER SLOT-STATS is off or unavailable).',
    });
  }
  if (!facts.dialsDataNodes) {
    issues.push({
      reason: 'not_dialed',
      detail: 'The monitor reaches this cluster through an agent or OTLP and cannot open node connections.',
    });
  } else {
    const server = serverIssue(facts.primaries);
    const command = commandIssue(facts.primaries);
    if (server) issues.push(server);
    if (command && (!server || (server.unread && !command.unread))) issues.push(command);
    const modules = server ? null : moduleIssue(facts.primaries, facts.moduleRefused);
    if (modules) issues.push(modules);
  }
  if (facts.aclDenied) {
    issues.push({
      reason: 'acl',
      detail: "The monitor's user was refused a slot migration command (NOPERM).",
    });
  }
  if (!facts.slotMigrationFlag) {
    issues.push({
      reason: 'flag_off',
      detail: 'Running slot moves is off on this install (BETTERDB_SLOT_MIGRATION).',
    });
  }
  if (facts.memoryStorage) {
    issues.push({
      reason: 'memory_storage',
      detail: 'Running slot moves needs durable storage (sqlite, turso or postgres).',
    });
  }
  if (!facts.signIn) {
    issues.push({
      reason: 'no_sign_in',
      detail: facts.cloud
        ? 'Approve and Auto need workspace roles, which cloud workspaces do not check yet.'
        : 'Auto needs a signed-in admin; this install runs without sign-in.',
    });
  }
  if (!facts.autoEntitled) {
    issues.push({ reason: 'tier', detail: 'Auto needs an Enterprise licence.' });
  }
  if (!facts.autoFlag) {
    issues.push({
      reason: 'auto_flag_off',
      detail: 'Auto is off on this install (BETTERDB_PLACEMENT_AUTO).',
    });
  }
  return issues;
}

export function isAclRefusal(message: string): boolean {
  return /\bNOPERM\b/i.test(message);
}

/** The module a CLUSTER MIGRATESLOTS refusal names as lacking atomic slot migration support. */
export function moduleRefusalOf(message: string): string | null {
  return /\bThe module (\S+) does not support atomic slot migrations\b/i.exec(message)?.[1] ?? null;
}

export function judgeUnconnectedPlacement(): PlacementSupport {
  return verdictOf([
    { reason: 'not_connected', detail: 'The monitor has not connected to this cluster yet.' },
  ]);
}

export function judgePlacementSupport(facts: PlacementSupportFacts): PlacementSupport {
  return verdictOf(issuesOf(facts), facts.cloud ? CLOUD_BLOCKERS : BLOCKERS);
}

function verdictOf(
  issues: PlacementSupportIssue[],
  blockers: Record<PlacementMode, readonly PlacementSupportReason[]> = BLOCKERS,
): PlacementSupport {
  const modeSupport = (mode: PlacementMode): PlacementModeSupport => {
    const blocking = issues.find((issue) => blockers[mode].includes(issue.reason));
    return { available: !blocking, blockedBy: blocking?.reason ?? null };
  };
  return {
    issues,
    modes: {
      observe: modeSupport('observe'),
      recommend: modeSupport('recommend'),
      approve: modeSupport('approve'),
      auto: modeSupport('auto'),
    },
  };
}
