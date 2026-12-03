import type {
  PlacementBlocker,
  PlacementBlockerKind,
  PlacementBlockerScope,
  PlacementGatePurpose,
  PlacementGateResult,
  PlacementMaintenanceWindow,
  PlacementSettings,
} from '@betterdb/shared';
import { DEFAULT_REBALANCE_POLICY, type NodeMemory } from '../anomaly-detection/rebalance-planner';

export const PLACEMENT_LATENCY_FLOOR_MS = 50;
export const PLACEMENT_EPOCH_WINDOW_MS = 5 * 60_000;
export const PLACEMENT_BUDGET_USED: PlacementBlocker = {
  kind: 'budget',
  scope: 'cluster',
  detail: 'The hourly migration budget is used up.',
};

const MIB = 1024 ** 2;

const sizeText = (bytes: number) =>
  bytes >= MIB ? `${Math.round(bytes / MIB)} MiB` : `${Math.round(bytes)} bytes`;

/** The share of `maxmemory` past which the planner warns `target_memory`; the gate warns at the same share. */
export const PLACEMENT_TARGET_MEMORY_SHARE = DEFAULT_REBALANCE_POLICY.targetMemoryShare;

export function placementMoveTooBig(
  bytes: number,
  settings: Pick<PlacementSettings, 'maxBytesPerHour'>,
): PlacementBlocker | null {
  if (bytes <= settings.maxBytesPerHour) return null;
  return {
    kind: 'budget',
    scope: 'cluster',
    detail: `This move would copy about ${sizeText(bytes)}, more than the ${sizeText(settings.maxBytesPerHour)} maxBytesPerHour allows in an hour.`,
  };
}

export function placementBudgetSpent(
  budget: { jobsUsed: number; bytesUsed: number },
  moveBytes: number,
  settings: Pick<PlacementSettings, 'maxMigrationsPerHour' | 'maxBytesPerHour'>,
): boolean {
  return (
    budget.jobsUsed >= settings.maxMigrationsPerHour ||
    budget.bytesUsed + moveBytes > settings.maxBytesPerHour
  );
}

export interface PlacementGateNode {
  id: string;
  address: string;
  role: 'master' | 'replica';
  state: 'healthy' | 'suspect' | 'failed';
  shardId: string;
  collected: boolean;
  epochChanged: boolean | null;
}

export interface PlacementGateSignal {
  metricType: string;
  nodeId: string | null;
  address?: string;
  openedAt: number;
}

export interface PlacementGateIncident {
  recovery: string;
  patterns: string[];
  signals: PlacementGateSignal[];
}

/** A node's `INFO memory`, as `nodeMemoryFromInfo` reads it; `maxBytes` 0 means no limit. */
export type PlacementNodeMemory = NodeMemory;

/**
 * `allkeys-*` makes room for any write by evicting keys, which is how a cache
 * normally runs. `noeviction` refuses writes past `maxmemory`, and so does a
 * `volatile-*` policy once no key with a TTL is left; an unread policy counts
 * as one that refuses.
 */
const evictsAnyKey = (policy: string | null | undefined) =>
  typeof policy === 'string' && policy.startsWith('allkeys-');

export interface PlacementGateMove {
  nodeId: string;
  sentAt: number;
}

export interface PlacementGateFacts {
  nodes: PlacementGateNode[];
  clusterStateOk: boolean | null;
  migrations: 'none' | 'running' | 'unknown';
  openEvents: PlacementGateSignal[];
  incidents: PlacementGateIncident[];
  incidentHistoryFrom: number | null;
  persistence: Record<string, { forkRunning: boolean } | null>;
  replication: Record<string, { replicasInSync: boolean } | null>;
  pingP50Ms: Record<string, number | null>;
  /** `INFO memory` of each node read, by node id; null or absent when it could not be read. */
  memory: Record<string, PlacementNodeMemory | null>;
  budget: { jobsUsed: number; bytesUsed: number };
  paused: boolean;
  supported: boolean;
  sourceShardId: string;
  targetShardIds: string[];
  moveCount: number;
  /** Estimated bytes of the move, for the size and hourly byte checks. */
  moveBytes: number;
  /**
   * Estimated bytes each target receives, by target shard id, for the memory
   * check. Only a step sets it. A whole plan leaves it out, as its bytes are not
   * split per target (a proposal's `moveBytes` is one step's estimate, for the
   * size check), so the memory check counts none for it.
   */
  incomingBytes?: Record<string, number>;
  sourceTriggerFiredAt: number | null;
  quarantinedShardIds: string[];
  churnSlots: { cooldown: number; noReturn: number } | null;
  actionMoves: PlacementGateMove[];
  unreadable: string[];
}

const CLUSTER_EVENTS: Record<string, PlacementBlockerKind> = {
  cluster_state: 'cluster_state',
  topology_divergence: 'topology_divergence',
  slot_migration_stuck: 'slot_migration_stuck',
  orphaned_slot_keys: 'orphaned_slot_keys',
  ghost_membership: 'ghost_membership',
};

const NODE_EVENTS: Record<string, PlacementBlockerKind> = {
  failover_churn: 'failover',
  replication_role: 'failover',
  lagging_promotion: 'failover',
  persistence_child: 'fork',
  fork_memory_risk: 'fork',
  command_p99: 'latency',
};

const REPLICA_EVENTS: Record<string, PlacementBlockerKind> = {
  replication_divergence: 'replication_divergence',
};

const SOURCE_SYMPTOMS = new Set(['command_p99', 'load_saturation', 'cpu_utilization']);

const MOVE_TRAFFIC = new Set(['ops_per_sec', 'input_kbps', 'output_kbps']);
const INCIDENT_IGNORED = new Set([
  'cluster_state',
  'hot_shard',
  'reshard_shard_skew',
  'slot_migration',
  'placement_action',
  'placement_rollback',
]);

const ROLLBACK_KINDS = new Set<PlacementBlockerKind>([
  'unhealthy_node',
  'migration_running',
  'cluster_state',
  'topology_divergence',
  'failover',
  'fork',
  'latency',
  'unknown',
]);

const AUTO_ONLY = new Set<PlacementBlockerKind>(['coverage', 'outside_window', 'quarantined']);

const WARNING_ONLY = new Set<PlacementBlockerKind>(['incident_history']);

const DAY_MS = 24 * 60 * 60_000;

const slotCount = (count: number) => `${count} slot${count === 1 ? '' : 's'}`;

export function insideMaintenanceWindow(
  windows: readonly PlacementMaintenanceWindow[],
  now: number,
): boolean {
  if (windows.length === 0) return true;
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  return windows.some((window) => {
    const [hours, minutes] = window.start.split(':').map(Number);
    const offset = (hours * 60 + minutes) * 60_000;
    return [today, today - DAY_MS].some((day) => {
      const start = day + offset;
      return (
        window.days.includes(new Date(day).getUTCDay()) &&
        now >= start &&
        now < start + window.durationMinutes * 60_000
      );
    });
  });
}

function sameBlocker(a: PlacementBlocker, b: PlacementBlocker): boolean {
  return a.kind === b.kind && a.scope === b.scope && a.nodeId === b.nodeId && a.detail === b.detail;
}

export function placementGate(
  facts: PlacementGateFacts,
  settings: PlacementSettings,
  now: number,
  purpose: PlacementGatePurpose,
): PlacementGateResult {
  const blockers: PlacementBlocker[] = [];
  const warnings: PlacementBlocker[] = [];
  const nodes = new Map(facts.nodes.map((node) => [node.id, node]));
  const { openEvents, incidents } = facts;
  const name = (nodeId: string) => nodes.get(nodeId)?.address ?? nodeId;
  const raise = (
    kind: PlacementBlockerKind,
    scope: PlacementBlockerScope,
    detail: string,
    nodeId?: string,
    asWarning = false,
  ) => {
    const blocker: PlacementBlocker = nodeId
      ? { kind, scope, nodeId, detail }
      : { kind, scope, detail };
    if (purpose === 'rollback') {
      if (!ROLLBACK_KINDS.has(kind) || (kind === 'latency' && scope === 'source')) return;
    }
    const list =
      asWarning || WARNING_ONLY.has(kind) || (AUTO_ONLY.has(kind) && purpose !== 'auto')
        ? warnings
        : blockers;
    if (!list.some((each) => sameBlocker(each, blocker))) list.push(blocker);
  };

  for (const read of facts.unreadable) raise('unknown', 'cluster', `Could not read ${read}.`);

  for (const node of facts.nodes) {
    if (node.state !== 'healthy') {
      raise(
        'unhealthy_node',
        'cluster',
        `${node.address} is ${node.state === 'failed' ? 'failed' : 'suspected of failing'}.`,
        node.id,
      );
    }
  }
  if (facts.migrations === 'running') {
    raise('migration_running', 'cluster', 'A slot migration is running.');
  } else if (facts.migrations === 'unknown') {
    raise('unknown', 'cluster', 'Could not confirm that no slot migration is running.');
  }
  if (facts.clusterStateOk === false) {
    raise('cluster_state', 'cluster', 'CLUSTER INFO reports the cluster state is not ok.');
  } else if (facts.clusterStateOk === null) {
    raise('unknown', 'cluster', 'Could not read CLUSTER INFO.');
  }
  for (const event of openEvents) {
    const kind = CLUSTER_EVENTS[event.metricType];
    if (kind) raise(kind, 'cluster', `An open ${event.metricType} event.`);
  }
  const tooBig = placementMoveTooBig(facts.moveBytes, settings);
  if (tooBig) {
    raise('budget', 'cluster', tooBig.detail);
  } else if (placementBudgetSpent(facts.budget, facts.moveBytes, settings)) {
    raise('budget', 'cluster', PLACEMENT_BUDGET_USED.detail);
  } else if (facts.budget.jobsUsed + facts.moveCount > settings.maxMigrationsPerHour) {
    raise(
      'budget',
      'cluster',
      `The plan's ${facts.moveCount} moves would go over the hourly migration budget, which has ${settings.maxMigrationsPerHour - facts.budget.jobsUsed} left.`,
    );
  }
  if (facts.paused) raise('paused', 'cluster', 'An admin paused slot moves.');
  if (!facts.supported)
    raise('unsupported', 'cluster', 'This cluster does not support slot moves.');

  const exempt = (scope: PlacementBlockerScope, signal: PlacementGateSignal) =>
    scope === 'source' &&
    SOURCE_SYMPTOMS.has(signal.metricType) &&
    facts.sourceTriggerFiredAt !== null &&
    signal.openedAt >= facts.sourceTriggerFiredAt;

  const moveCaused = (signal: PlacementGateSignal) =>
    MOVE_TRAFFIC.has(signal.metricType) &&
    facts.actionMoves.some(
      (move) => move.nodeId === signal.nodeId && signal.openedAt >= move.sentAt,
    );

  for (const event of openEvents) {
    const kind = NODE_EVENTS[event.metricType] ?? REPLICA_EVENTS[event.metricType];
    if (kind && event.nodeId === null) {
      raise(kind, 'cluster', `An open ${event.metricType} event on a node it does not name.`);
    }
  }

  if (facts.incidentHistoryFrom !== null) {
    raise(
      'incident_history',
      'cluster',
      `The incident history is longer than one read, so open incidents were checked back to ${new Date(facts.incidentHistoryFrom).toISOString()} only.`,
    );
  }

  for (const incident of incidents) {
    if (
      incident.signals.some(
        (signal) => signal.nodeId === null && !INCIDENT_IGNORED.has(signal.metricType),
      )
    ) {
      raise('unknown', 'cluster', 'An open incident involves a node it does not name.');
    }
  }

  // The planner warns `target_memory` once, when it makes the plan. A run sends its
  // steps minutes apart, and the estimate of the earlier ones can be wrong (big
  // keys), so each step, the first one included, reads the target primary's memory
  // again, with the bytes that target receives (`incomingBytes`). A whole plan
  // counts none, so it only judges a target already past maxmemory, and adds no
  // 80% warning next to the planner's.
  const judgeTargetMemory = (primary: PlacementGateNode, shardId: string) => {
    if (purpose === 'rollback') return;
    // `?.`: a caller that sends no memory map at all is held as unknown, not thrown on.
    const memory = facts.memory?.[shardId];
    if (!memory) {
      raise('unknown', 'target', `Could not read INFO memory on ${primary.address}.`, shardId);
      return;
    }
    if (memory.maxBytes <= 0) return;
    const incoming = Math.max(0, facts.incomingBytes?.[shardId] ?? 0);
    const after = memory.usedBytes + incoming;
    const moving = incoming > 0 ? ` and about ${sizeText(incoming)} moving in` : '';
    const counts = `${sizeText(memory.usedBytes)} used${moving}, over ${sizeText(memory.maxBytes)}`;
    if (after > memory.maxBytes) {
      if (evictsAnyKey(memory.policy)) {
        raise(
          'target_memory',
          'target',
          `${primary.address} would go past its maxmemory and evict keys under ${memory.policy}: ${counts}.`,
          shardId,
          true,
        );
      } else {
        raise(
          'target_memory',
          'target',
          `${primary.address} would go past its maxmemory: ${counts}.`,
          shardId,
        );
      }
      return;
    }
    if (incoming === 0 || evictsAnyKey(memory.policy)) return;
    if (after > PLACEMENT_TARGET_MEMORY_SHARE * memory.maxBytes) {
      raise(
        'target_memory',
        'target',
        `${primary.address} would be at ${Math.floor((after / memory.maxBytes) * 100)}% of its ${sizeText(memory.maxBytes)} maxmemory: ${sizeText(memory.usedBytes)} used${moving}.`,
        shardId,
        true,
      );
    }
  };

  const judgeShard = (scope: Exclude<PlacementBlockerScope, 'cluster'>, shardId: string) => {
    const members = facts.nodes.filter((node) => node.shardId === shardId);
    if (!members.some((node) => node.id === shardId && node.role === 'master')) {
      raise(
        'unknown',
        scope,
        `Shard ${name(shardId)} has no primary in the cluster view.`,
        shardId,
      );
    }
    for (const node of members) {
      const events = openEvents.filter((event) => event.nodeId === node.id);
      if (node.collected) {
        for (const event of events) {
          const kind =
            NODE_EVENTS[event.metricType] ??
            (node.role === 'replica' ? REPLICA_EVENTS[event.metricType] : undefined);
          if (kind && !exempt(scope, event)) {
            raise(kind, scope, `An open ${event.metricType} event on ${node.address}.`, node.id);
          }
        }
      } else if (node.epochChanged === true) {
        raise(
          'failover',
          scope,
          `The config epoch of ${node.address} changed in the last 5 minutes.`,
          node.id,
        );
      } else if (node.epochChanged === null) {
        raise('unknown', scope, `Could not tell whether ${node.address} failed over.`, node.id);
      }
      const leaving = purpose === 'rollback' && scope === 'source';
      const persistence = facts.persistence[node.id];
      if (!persistence) {
        if (!leaving)
          raise('unknown', scope, `Could not read INFO persistence on ${node.address}.`, node.id);
      } else if (persistence.forkRunning) {
        raise('fork', scope, `${node.address} is saving to disk in a fork.`, node.id);
      }
      const ping = facts.pingP50Ms[node.id];
      const limit = Math.max(PLACEMENT_LATENCY_FLOOR_MS, settings.abortLatencyMs);
      if (ping === null || ping === undefined) {
        if (!leaving) raise('unknown', scope, `${node.address} did not answer PING.`, node.id);
      } else if (ping > limit) {
        raise(
          'latency',
          scope,
          `${node.address} answers PING in ${Math.round(ping)} ms, over ${limit} ms.`,
          node.id,
        );
      }
      for (const incident of incidents) {
        const signals = incident.signals.filter(
          (signal) =>
            signal.nodeId === node.id &&
            !INCIDENT_IGNORED.has(signal.metricType) &&
            !exempt(scope, signal) &&
            (incident.patterns.includes('node_failover') || !moveCaused(signal)),
        );
        if (signals.length === 0) continue;
        if (incident.patterns.includes('node_failover')) {
          raise('failover', scope, `A failover incident involves ${node.address}.`, node.id);
        }
        raise('incident', scope, `An open incident involves ${node.address}.`, node.id);
      }
    }
    const primary = nodes.get(shardId);
    if (primary && members.some((node) => node.role === 'replica' && !node.collected)) {
      const replication = facts.replication[shardId];
      if (!replication) {
        if (!(purpose === 'rollback' && scope === 'source')) {
          raise(
            'unknown',
            scope,
            `Could not read INFO replication on ${primary.address}.`,
            shardId,
          );
        }
      } else if (!replication.replicasInSync) {
        raise(
          'replication_divergence',
          scope,
          `A replica of ${primary.address} is not online and in sync.`,
          shardId,
        );
      }
    }
    if (scope === 'target' && primary) judgeTargetMemory(primary, shardId);
    const unwatched = members.filter((node) => !node.collected);
    if (unwatched.length > 0) {
      raise(
        'coverage',
        scope,
        `The monitor does not connect to ${unwatched.map((node) => node.address).join(', ')}.`,
        shardId,
      );
    }
  };

  judgeShard('source', facts.sourceShardId);
  for (const shardId of facts.targetShardIds) judgeShard('target', shardId);

  if (settings.excludedShardIds.includes(facts.sourceShardId)) {
    raise('excluded', 'source', 'The placement policy excludes this shard.');
  }
  if (facts.churnSlots && facts.churnSlots.cooldown > 0) {
    raise(
      'cooldown',
      'source',
      `${slotCount(facts.churnSlots.cooldown)} of this move moved in the last ${settings.slotCooldownDays} days.`,
    );
  }
  if (facts.churnSlots && facts.churnSlots.noReturn > 0) {
    raise(
      'no_return',
      'target',
      `${slotCount(facts.churnSlots.noReturn)} of this move would go back to a shard they left in the last ${settings.noReturnDays} days.`,
    );
  }
  if (facts.quarantinedShardIds.includes(facts.sourceShardId)) {
    raise('quarantined', 'source', 'A move off this shard was rolled back in the last 24 hours.');
  }
  if (!insideMaintenanceWindow(settings.maintenanceWindows, now)) {
    raise('outside_window', 'cluster', 'Outside every maintenance window.');
  }

  return { allowed: blockers.length === 0, blockers, warnings };
}
