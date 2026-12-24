import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LicenseService } from '@proprietary/licenses/license.service';
import {
  DEFAULT_PLACEMENT_SETTINGS,
  Feature,
  clusterNodeState,
  WEBHOOK_EVENTS_PRO_SERVICE,
  type IWebhookEventsProService,
  type PlacementAutoOptIn,
  type PlacementModeChangedData,
  PLACEMENT_DEFAULT_MODE,
  PLACEMENT_MODES,
  PLACEMENT_SETTABLE_MODES,
  placementLoosens,
  excludedShardNodeIds,
  validatePlacementSettings,
  type PlacementAction,
  type PlacementActionListParams,
  type PlacementActionView,
  type PlacementActionViewPage,
  type PlacementApprover,
  type PlacementBlocker,
  type PlacementGatePurpose,
  type PlacementGateResult,
  type PlacementStep,
  type PlacementMode,
  type PlacementPolicy,
  type PlacementPolicyInvalid,
  type PlacementPolicySaved,
  type PlacementRecommendation,
  type PlacementSettings,
  type PlacementStatus,
  type PlacementSupport,
  type PlacementSupportReason,
  type PlacementTriggerRead,
} from '@betterdb/shared';
import type { StoragePort } from '@app/common/interfaces/storage-port.interface';
import { ConnectionRegistry } from '@app/connections/connection-registry.service';
import { dialsDataNodes } from '@app/connections/data-node-reach';
import { PrometheusService } from '@app/prometheus/prometheus.service';
import { ShardLoadService } from '@app/cluster/shard-load.service';
import type { ShardLoadSample } from '@app/cluster/shard-load';
import { ClusterMetricsService } from '@app/cluster/cluster-metrics.service';
import { WORKSPACE_CONFIG, type WorkspaceConfig } from '@app/auth/workspace-config';
import { isManagedProviderBuild } from '@app/monitor/provider-detector';
import { withTimeout } from '@app/common/utils/with-timeout';
import type { ClusterNode } from '@app/common/types/metrics.types';
import { AnomalyService } from '../anomaly-detection/anomaly.service';
import { PlacementRunnerService } from './placement-runner.service';
import { ActivityService, type ActivityActor } from '@app/activity/activity.service';
import type { ServedHotShardDetail } from '../anomaly-detection/hot-shard-detector';
import {
  DEFAULT_REBALANCE_POLICY,
  PlacementPolicyUnreadableError,
  type RebalanceExecution,
  type RebalancePlan,
  type RebalancePolicy,
} from '../anomaly-detection/rebalance-planner';
import {
  type ConfirmedMove,
  type RebalanceRunActor,
  type RebalanceRunResult,
} from '../anomaly-detection/slot-rebalance-run';
import type {
  PlacementActionCancelResult,
  PlacementApproveResult,
  PlacementRejectResult,
  PlacementRollbackPreview,
  PlacementRollbackResult,
} from './placement-runner';
import { PLACEMENT_HTTP_STATUS } from './placement-http';
import { AUTO_NO_ROOM, PlacementProposer, type PlacementChurn } from './placement-proposer';
import {
  PLACEMENT_BREAKER_WINDOW_MS,
  autoDropReason,
  autoSupportHere,
  type AutoDrop,
} from './placement-auto';
import { SYSTEM_MODE_CHANGE_ACTOR, SYSTEM_PLACEMENT_ACTOR } from './placement-actor';
import {
  isAclRefusal,
  moduleRefusalOf,
  judgePlacementSupport,
  judgeUnconnectedPlacement,
  managedPlacementProvider,
  type PlacementPrimaryRead,
} from './placement-support';
import { placementBalance } from './placement-balance';
import { PlacementTriggers } from './placement-trigger';
import { PLACEMENT_EPOCH_WINDOW_MS, placementGate, placementMoveTooBig } from './placement-gate';
import { slotsOf } from './placement-steps';
import {
  exportRateOf,
  PLACEMENT_EXPORT_OVERRUN_HOLD_MS,
  type PlacementExportFacts,
} from './placement-export-buffer';
import { pingBaselineFrom } from './placement-guard';
import { PLACEMENT_QUARANTINE_MS, quarantinedShardIds } from './placement-rollback';
import { PLACEMENT_STALE_CLIENTS_MS, staleClientsOf } from './placement-redirects';
import {
  PlacementEpochs,
  placementGateFactsOf,
  readPlacementCluster,
  type PlacementClusterRead,
} from './placement-facts';

// Discovery of the seed has no deadline of its own. A refusal response must not
// wait on it: when this passes, the refusal stays published with no topology.
export const MODULE_REFUSAL_TOPOLOGY_MS = 2_000;

const SUPPORT_CACHE_MS = 30_000;
const POLICY_CACHE_MS = 30_000;
const SHARD_NODES_TIMEOUT_MS = 2_000;
const GATE_CACHE_MS = 10_000;
/** Action states a step that failed on its export buffer ends in. */
const EXPORT_FAILED_STATES = new Set<PlacementAction['state']>([
  'failed',
  'aborted',
  'rollback_failed',
  'rollback_blocked',
]);
const DISPLAY_GATE_CACHE_MS = 30_000;
const WARN_EVERY_MS = 60_000;

function gateCacheKey(
  connectionId: string,
  plan: RebalancePlan,
  slot: 'run' | 'display',
  purpose: 'approve' | 'auto',
): string {
  const key = `${connectionId}\u0000${plan.sourceShardId}`;
  const slotted = slot === 'display' ? `${key}\u0000display` : key;
  return purpose === 'auto' ? `${slotted}\u0000auto` : slotted;
}

export interface PlacementRequest {
  actor: ActivityActor;
  ip: string;
  source: Exclude<PlacementApprover['source'], 'system'>;
  recorded?: () => void;
}

export interface PlacementFailure {
  action:
    | 'placement.action.approve'
    | 'placement.action.reject'
    | 'placement.action.cancel'
    | 'placement.action.rollback'
    | 'placement.paused'
    | 'placement.resumed';
  statusCode: number;
  connectionId: string;
  targetType: 'placement_action' | 'connection';
  targetId: string;
}

const NOT_APPROVE_MODE: PlacementBlocker = {
  kind: 'mode',
  scope: 'cluster',
  detail: 'Approving needs the cluster in Approve mode.',
};

const AUTO_NEEDS_ADMIN = 'Auto needs a signed-in admin.';
const AUTO_NEEDS_NAME = 'Type the connection name to turn on Auto.';

export class PlacementModeError extends Error {
  constructor(
    message: string,
    readonly blockedBy: PlacementSupportReason | null = null,
  ) {
    super(message);
  }
}

const OBSERVE_MODE: PlacementGateResult = {
  allowed: false,
  blockers: [
    {
      kind: 'mode',
      scope: 'cluster',
      detail: 'Slot moves are off while the cluster is in Observe mode.',
    },
  ],
  warnings: [],
};

const AUTO_OFF: PlacementGateResult = {
  allowed: false,
  blockers: [
    {
      kind: 'mode',
      scope: 'cluster',
      detail: 'Auto is no longer on, so the steps of this Auto move that have not started are held.',
    },
  ],
  warnings: [],
};

const SLOT_MIGRATION_OFF: PlacementGateResult = {
  allowed: false,
  blockers: [
    {
      kind: 'unsupported',
      scope: 'cluster',
      detail: 'Running slot moves is off on this install (BETTERDB_SLOT_MIGRATION).',
    },
  ],
  warnings: [],
};

export class PlacementPolicyError extends Error {
  constructor(readonly errors: string[]) {
    super(`The placement policy is not valid: ${errors.join('; ')}`);
  }
}

export class PlacementPolicyConflictError extends Error {
  constructor() {
    super('The placement policy changed since it was read');
  }
}

export { PlacementPolicyUnreadableError };

export interface PlacementGateSubject {
  sourceShardId: string;
  targetShardIds: readonly string[];
  moveCount: number;
  moveBytes?: number;
  /** Bytes each target receives, for the memory check. A step sets it; a plan does not. */
  incomingBytes?: Readonly<Record<string, number>>;
  moves?: readonly ConfirmedMove[];
  /** Bytes of each move, in `moves` order, when known; the export buffer check forecasts each move on its own. */
  moveBytesEach?: number[];
}

export interface PlacementGateOptions {
  now?: number;
  actionId?: string;
  sourceTriggerFiredAt?: number | null;
  policy?: PlacementSettingsRead;
  churn?: PlacementChurn | null;
}

export interface PlacementSettingsRead {
  settings: PlacementSettings;
  version: number;
  invalid: PlacementPolicyInvalid | null;
  paused?: boolean;
  autoOptIn?: PlacementAutoOptIn | null;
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

function settingsReadOf(policy: PlacementPolicy | null): PlacementSettingsRead {
  return {
    settings: policy?.settings ?? DEFAULT_PLACEMENT_SETTINGS,
    version: policy?.version ?? 0,
    invalid: policy?.invalid ?? null,
    paused: policy?.pausedAt !== undefined,
    autoOptIn: policy?.autoOptIn ?? null,
  };
}

@Injectable()
export class PlacementService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PlacementService.name);
  private readonly warnedAt = new Map<string, number>();
  private readonly invalidWarned = new Map<string, string>();
  private readonly clusterNodes = new Map<string, readonly ClusterNode[]>();
  private readonly policyCache = new Map<string, { at: number; policy: PlacementPolicy | null }>();
  private readonly policyGeneration = new Map<string, number>();
  private readonly supportCache = new Map<
    string,
    { at: number; support: PlacementSupport; licenceSettled: boolean; autoEntitled: boolean }
  >();
  private readonly supportReads = new Map<string, Promise<PlacementSupport>>();
  private readonly autoLaunchHolds = new Map<string, string>();
  private readonly nodeCpuReads = new Set<string>();
  private readonly aclDenied = new Map<string, string | null>();
  private readonly moduleRefused = new Map<string, { module: string; topology: string | null }>();
  private readonly triggers = new PlacementTriggers();
  private readonly policyRefreshes = new Map<string, Promise<unknown>>();
  private readonly policyReads = new Map<string, Promise<PlacementPolicy | null>>();
  private readonly epochs = new PlacementEpochs();
  private readonly recentActions = new Map<
    string,
    { at: number; revision: number; read: Promise<PlacementAction[] | null> }
  >();
  private readonly rateSteps = new Map<
    string,
    { at: number; revision: number; read: Promise<PlacementStep[]> }
  >();
  private readonly overrunSteps = new Map<
    string,
    {
      at: number;
      revision: number;
      read: Promise<{ steps: PlacementStep[]; unreadable: boolean }>;
    }
  >();
  private readonly gateCache = new Map<
    string,
    { at: number; key: string; shardIds: string[]; version: number; gate: PlacementGateResult }
  >();
  private proposer: PlacementProposer | null = null;
  private readonly gateReads = new Map<
    string,
    {
      key: string;
      shardIds: string[];
      version: number | null;
      read: Promise<PlacementGateResult>;
    }
  >();
  private stopListening: (() => void) | null = null;

  constructor(
    @Inject('STORAGE_CLIENT') private readonly storage: StoragePort,
    private readonly registry: ConnectionRegistry,
    private readonly anomaly: AnomalyService,
    private readonly runner: PlacementRunnerService,
    private readonly config: ConfigService,
    private readonly prometheus: PrometheusService,
    @Optional() @Inject(WORKSPACE_CONFIG) private readonly workspace?: WorkspaceConfig,
    @Optional() private readonly shardLoad?: ShardLoadService,
    @Optional() private readonly clusterMetrics?: ClusterMetricsService,
    @Optional() private readonly activity?: ActivityService,
    @Optional() private readonly license?: LicenseService,
    @Optional()
    @Inject(WEBHOOK_EVENTS_PRO_SERVICE)
    private readonly webhooks?: Pick<IWebhookEventsProService, 'dispatchPlacementModeChanged'>,
  ) {}

  onModuleInit(): void {
    this.anomaly.setRebalancePolicyResolver((seedId) => this.rebalancePolicyFor(seedId));
    this.runner.setGate(
      async (action, step, read) => {
        if (!this.slotMigrationOn()) return SLOT_MIGRATION_OFF;
        const policy = read ?? (await this.storedPolicyOf(action.connectionId));
        if (policy.mode === 'observe') return OBSERVE_MODE;
        const purpose =
          action.kind === 'rollback'
            ? 'rollback'
            : action.modeAtCreation === 'auto'
              ? 'auto'
              : 'approve';
        if (purpose === 'auto' && policy.mode !== 'auto') return AUTO_OFF;
        return this.gateFor(
          action.connectionId,
          {
            sourceShardId: step.sourceNodeId,
            targetShardIds: [step.targetNodeId],
            moveCount: 1,
            moveBytes: step.bytesEstimated,
            incomingBytes: { [step.targetNodeId]: step.bytesEstimated },
            moves: [{ targetShardId: step.targetNodeId, ranges: step.ranges }],
          },
          purpose,
          { actionId: action.id, policy },
        );
      },
      (seedId) => this.storedPolicyOf(seedId),
      async (seedId) => this.policyReadOf(seedId, await this.cachedPolicy(seedId)),
    );
    this.runner.setProposer(this.proposerOf());
    this.runner.setAutoPause((seedId, jobName) => this.pauseAuto(seedId, jobName));
    this.anomaly.setClusterNodesObserver((connectionId, nodes, at) => {
      this.clusterNodes.set(connectionId, nodes);
      this.observeEpochs(connectionId, nodes, at);
    });
    this.stopListening?.();
    this.stopListening =
      this.shardLoad?.addListener({
        tracking: (seedId) => this.refreshPolicy(seedId),
        sample: (seedId, sample) => this.observeSample(seedId, sample),
        reset: (seedId) => this.triggers.reset(seedId),
      }) ?? null;
  }

  private proposerOf(): () => Promise<void> {
    const proposer = new PlacementProposer({
      store: this.storage,
      plansOf: (seedId) => this.anomaly.placementPlans(seedId),
      triggerOf: (seedId, shardId) => this.triggerOf(seedId, shardId),
      slotOwnersOf: (seedId) =>
        this.freshSample(seedId)
          ?.shards.filter((shard) => shard.slotCount > 0)
          .map((shard) => shard.nodeId) ?? null,
      noPlanOf: (seedId, shardId) => this.anomaly.placementNoPlan(seedId, shardId),
      clusterNodesOf: (seedId) => this.clusterNodes.get(seedId) ?? null,
      policyOf: async (seedId) => {
        const policy = await this.readPolicy(seedId);
        const read = settingsReadOf(policy);
        return {
          ...read,
          paused: read.paused === true,
          mode: await this.runningMode(seedId, policy),
        };
      },
      churnOf: (seedId, moves, settings) => this.churnSlots(seedId, moves, settings, Date.now()),
      budgetOf: (seedId) => this.runner.budgetOf(seedId),
      bytesPerKeyOf: (seedId, shardId) => this.anomaly.bytesPerKeyOf(seedId, shardId),
      knows: (seedId) => Boolean(this.registry.getConfig(seedId)),
      monitorId: this.runner.monitorId,
      expire: (actionId, message) => this.runner.expireProposal(actionId, message),
      proposed: (action) => this.anomaly.placementActionProposed(action.connectionId, action),
      launch: (action, steps) => this.runner.launchApproved(action, steps),
      loadBeforeOf: (seedId, policy, pingBaseline) =>
        this.runner.autoLoadBefore(seedId, policy.settings, policy.version, pingBaseline),
      autoGateOf: async (seedId, plan, churn) => {
        const targetShardIds = [...new Set(plan.moves.map((move) => move.targetShardId))];
        const { gate, read } = await this.gateAndRead(
          seedId,
          {
            sourceShardId: plan.sourceShardId,
            targetShardIds,
            moveCount: plan.moves.length,
            moves: plan.moves.map(({ targetShardId, ranges }) => ({ targetShardId, ranges })),
          },
          'auto',
          { churn },
        );
        return {
          gate,
          pingBaseline:
            pingBaselineFrom(read.nodeFacts, [plan.sourceShardId, ...targetShardIds]) ?? [],
        };
      },
      autoHeldOf: (seedId) => this.autoLaunchHolds.get(seedId) ?? null,
      recheckOf: async (seedId, plan) => {
        const prepared = await this.anomaly.prepareSlotMove(
          seedId,
          plan.sourceShardId,
          plan.moves.map(({ targetShardId, ranges }) => ({ targetShardId, ranges })),
          { part: true },
        );
        switch (prepared.status) {
          case 'ready':
            return null;
          case 'changed':
            return prepared.reason;
          case 'blocked':
            return prepared.blockedBy;
          case 'refused':
            return prepared.message;
          default:
            return prepared.status;
        }
      },
      warn: (message) => this.logger.warn(message),
    });
    this.proposer = proposer;
    return async () => {
      await proposer.tick((await this.checkAutoClusters()) ?? undefined);
    };
  }

  private async checkAutoClusters(): Promise<PlacementPolicy[] | null> {
    let policies: PlacementPolicy[];
    try {
      policies = await this.storage.listPlacementPolicies();
    } catch (err) {
      this.logger.warn(
        `Could not read the placement policies to check Auto: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
    const checked = await Promise.all(
      policies.map((policy) =>
        policy.mode === 'auto' && this.registry.getConfig(policy.connectionId)
          ? this.checkedAuto(policy.connectionId, policy)
          : policy,
      ),
    );
    return checked.flatMap((policy) => (policy ? [policy] : []));
  }

  private async checkedAuto(
    seedId: string,
    policy: PlacementPolicy | null,
  ): Promise<PlacementPolicy | null> {
    try {
      return await this.checkAuto(seedId, policy);
    } catch (err) {
      this.logger.warn(
        `Could not check Auto on ${seedId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return policy;
    }
  }

  private async checkAuto(
    seedId: string,
    policy: PlacementPolicy | null,
  ): Promise<PlacementPolicy | null> {
    const optIn = policy?.autoOptIn;
    const config = this.registry.getConfig(seedId);
    if (
      policy?.mode !== 'auto' ||
      !optIn ||
      !config ||
      optIn.host !== config.host ||
      optIn.port !== config.port
    ) {
      this.autoLaunchHolds.delete(seedId);
      return policy;
    }
    const now = Date.now();
    const support = await this.support(seedId);
    const recent = await this.recentActionsOf(seedId, now);
    const drop = autoDropReason({ optIn, issues: support.issues, recent: recent ?? [], now });
    if (!drop) {
      if (recent === null) this.autoLaunchHolds.set(seedId, AUTO_HISTORY_UNREAD);
      else this.autoLaunchHolds.delete(seedId);
      return policy;
    }
    let dropped: PlacementPolicy | null;
    try {
      dropped = await this.dropAuto(seedId, optIn.at, drop);
    } catch (err) {
      this.autoLaunchHolds.set(seedId, autoDropUnsaved(drop.detail));
      throw err;
    }
    this.autoLaunchHolds.delete(seedId);
    return dropped ?? (await this.readPolicy(seedId));
  }

  private autoEntitled(): boolean {
    return this.license?.hasFeature(Feature.PLACEMENT_AUTO) === true;
  }

  private licenceSettled(): boolean {
    if (!this.license) return true;
    return this.license.isValidationComplete() && !this.license.lastValidationFailed();
  }

  private async dropAuto(
    seedId: string,
    optInAt: number,
    drop: AutoDrop,
    version?: number,
  ): Promise<PlacementPolicy | null> {
    const now = Date.now();
    const saved = await this.storage.dropPlacementAuto({
      connectionId: seedId,
      optInAt,
      ...(version !== undefined ? { version } : {}),
      drop: { ...drop, at: now },
      updatedAt: now,
    });
    if (!saved) return null;
    this.advancePolicy(seedId);
    this.policyCache.set(seedId, { at: now, policy: saved });
    this.logger.warn(`Auto on ${seedId} dropped to Approve: ${drop.detail}`);
    this.activity
      ?.record({
        actor: SYSTEM_PLACEMENT_ACTOR,
        action: 'placement.mode.dropped',
        statusCode: 200,
        ip: '',
        connectionId: seedId,
        targetType: 'connection',
        targetId: seedId,
        details: { from: 'auto', to: 'approve', reason: drop.reason, detail: drop.detail },
      })
      .catch((err: unknown) => {
        this.logger.warn(
          `Could not record placement.mode.dropped: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    this.modeChanged(seedId, {
      from: 'auto',
      to: 'approve',
      reason: drop.reason,
      actor: SYSTEM_MODE_CHANGE_ACTOR,
      detail: drop.detail,
    });
    return saved;
  }

  onModuleDestroy(): void {
    this.stopListening?.();
    this.stopListening = null;
    this.anomaly.setClusterNodesObserver(null);
  }

  private observeEpochs(connectionId: string, nodes: readonly ClusterNode[], at: number): void {
    if (!this.epochs.has(connectionId)) return;
    const reads = nodes.flatMap((node) => {
      if (node.flags.includes('master')) {
        return [{ id: node.id, shardId: node.id, configEpoch: node.configEpoch }];
      }
      if (node.flags.includes('slave') || node.flags.includes('replica')) {
        return [{ id: node.id, shardId: node.master, configEpoch: node.configEpoch }];
      }
      return [];
    });
    this.epochs.observe(
      connectionId,
      reads,
      at,
      this.runner.movedShardsSince(connectionId, at - PLACEMENT_EPOCH_WINDOW_MS),
    );
  }

  private observeSample(seedId: string, sample: ShardLoadSample): void {
    if (!this.registry.getConfig(seedId)) return;
    const cached = this.policyCache.get(seedId);
    if (!cached || Date.now() - cached.at >= POLICY_CACHE_MS) this.refreshPolicy(seedId);
    this.triggers.observe(
      seedId,
      withEmptyPrimaries(sample, this.clusterNodes.get(seedId)),
      this.prometheus.shardLoadStalenessMs,
    );
    this.readNodeCpu(seedId);
  }

  private readNodeCpu(seedId: string): void {
    if (this.nodeCpuReads.has(seedId)) return;
    const cached = this.policyCache.get(seedId);
    const mode = cached ? this.modeOf(cached.policy, seedId) : PLACEMENT_DEFAULT_MODE;
    if (mode === 'observe' && !this.runner.actionOpen(seedId)) return;
    this.nodeCpuReads.add(seedId);
    void this.anomaly
      .readPrimaryCpu(seedId)
      .then((cpuByNode) => {
        if (!cpuByNode) return;
        const nodes = Object.entries(cpuByNode);
        const at = Date.now();
        this.runner.observeNodeCpu(
          seedId,
          at,
          Object.fromEntries(nodes.map(([node, read]) => [node, read.cpuSec])),
          Object.fromEntries(nodes.map(([node, read]) => [node, read.at])),
        );
        const counted = nodes.filter(
          ([, read]) => read.moved !== undefined && read.commands !== undefined,
        );
        if (counted.length > 0) {
          this.runner.observeNodeRedirects(seedId, {
            at,
            movedByNode: Object.fromEntries(counted.map(([node, read]) => [node, read.moved!])),
            commandsByNode: Object.fromEntries(
              counted.map(([node, read]) => [node, read.commands!]),
            ),
            atByNode: Object.fromEntries(counted.map(([node, read]) => [node, read.at])),
          });
        }
      })
      .catch((err: unknown) => {
        this.logger.debug(
          `Could not read the CPU of the primaries of ${seedId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      })
      .finally(() => this.nodeCpuReads.delete(seedId));
  }

  private refreshPolicy(seedId: string): void {
    if (this.policyRefreshes.has(seedId) || !this.registry.getConfig(seedId)) return;
    const refresh = this.readPolicy(seedId)
      .catch(() => null)
      .finally(() => this.policyRefreshes.delete(seedId));
    this.policyRefreshes.set(seedId, refresh);
  }

  // The support verdict alone, from the same cache getStatus reads. The scaling
  // recommendation asks it whether slot moves can help before it recommends a shard.
  async supportOf(connectionId: string): Promise<PlacementSupport> {
    return this.support(this.seedOf(connectionId));
  }

  async getStatus(connectionId: string): Promise<PlacementStatus> {
    const seedId = this.seedOf(connectionId);
    return this.statusOf(
      seedId,
      this.readPolicy(seedId).then((policy) => this.checkedAuto(seedId, policy)),
    );
  }

  private async statusOf(
    seedId: string,
    policyRead: Promise<PlacementPolicy | null> | PlacementPolicy,
  ): Promise<PlacementStatus> {
    const [policy, read] = await Promise.all([policyRead, this.support(seedId)]);
    const support = this.supportHere(seedId, policy, read);
    const mode = this.modeOf(policy, seedId);
    const effectiveMode = effectiveModeOf(mode, support);
    const snapshot = settingsReadOf(policy);
    const { settings, version, invalid } = snapshot;
    const selectableModes = PLACEMENT_SETTABLE_MODES.filter((each) => read.modes[each].available);
    const recommendations =
      mode === 'observe' ? [] : await this.recommendationsOf(seedId, snapshot, effectiveMode);
    return {
      connectionId: seedId,
      connectionName: this.connectionNameOf(seedId),
      mode,
      effectiveMode,
      selectableModes,
      support,
      balance: placementBalance(this.freshSample(seedId), settings, (shardId) =>
        this.triggerOf(seedId, shardId),
      ),
      settings,
      policyVersion: version,
      policyInvalid: invalid,
      pausedAt: policy?.pausedAt ?? null,
      autoOptIn: policy?.autoOptIn ?? null,
      autoDrop: policy?.autoDrop ?? null,
      recommendations,
    };
  }

  private async recommendationsOf(
    seedId: string,
    policy: PlacementSettingsRead,
    effectiveMode: PlacementMode,
  ): Promise<PlacementRecommendation[]> {
    const auto = effectiveMode === 'auto';
    const found = this.anomaly.placementPlans(seedId);
    const proposer = this.proposer;
    const sized =
      auto && proposer
        ? await Promise.all(
            found.map((plan) =>
              proposer.autoPlanOf(seedId, plan, policy.settings).catch((err: unknown) => {
                this.warnSparingly(
                  `${seedId}\u0000auto-size`,
                  `Could not size the Auto plan of ${plan.sourceShardId} on ${seedId}: ${err instanceof Error ? err.message : String(err)}`,
                );
                return { plan, stepBytes: null, fits: true };
              }),
            ),
          )
        : null;
    const plans = sized ? sized.map((each) => each.plan) : found;
    const stepBytesOf = sized
      ? async (plan: RebalancePlan): Promise<number[]> => {
          const stepBytes = sized[plans.indexOf(plan)]?.stepBytes ?? null;
          if (stepBytes === null) {
            throw new Error(`Could not read the key size of ${plan.sourceShardId}`);
          }
          return stepBytes;
        }
      : undefined;
    const gates = await this.cachedGates(
      seedId,
      plans,
      policy,
      'run',
      stepBytesOf,
      auto ? 'auto' : 'approve',
    );
    return plans.map((plan, index) => ({
      sourceShardId: plan.sourceShardId,
      targetShardIds: targetsOf(plan.moves),
      gate: sized ? sizedGate(sized[index], gates[index]) : gates[index],
      execution: plan.execution ?? { available: false },
      autoHold: auto ? (this.proposer?.autoHoldOf(seedId, plan.sourceShardId) ?? null) : null,
    }));
  }

  async setSettings(
    connectionId: string,
    input: unknown,
    version: number,
  ): Promise<PlacementPolicySaved> {
    const validated = validatePlacementSettings(input);
    if (!validated.ok) throw new PlacementPolicyError(validated.errors);
    const seedId = this.seedOf(connectionId);
    const current = await this.storage.getPlacementPolicy(seedId);
    const expansion = await this.withShardNodes(seedId, validated.settings);
    const loosens = placementLoosens(settingsReadOf(current).settings, expansion.settings);
    const optInAt = current?.autoOptIn?.at ?? null;
    const dropped =
      loosens.length > 0 && optInAt !== null && current?.mode === 'auto' && current.version === version
        ? await this.dropAuto(
            seedId,
            optInAt,
            {
              reason: 'policy_loosened',
              detail: `A policy save that loosens ${loosens.join(', ')} was started.`,
            },
            version,
          )
        : null;
    const saved = await this.storage.savePlacementSettings(
      {
        connectionId: seedId,
        settings: expansion.settings,
        updatedAt: Date.now(),
        modeIfNew: this.modeOf(dropped ?? current, seedId),
        ...(loosens.length > 0 ? { autoOptInAt: dropped ? null : optInAt } : {}),
      },
      version,
    );
    if (!saved) throw new PlacementPolicyConflictError();
    if (expansion.problem !== null) {
      this.logger.warn(
        `The placement policy of ${seedId} was saved with the excluded shards as typed: the other nodes of each shard were not added (${expansion.problem}).`,
      );
    }
    this.advancePolicy(seedId);
    this.policyCache.set(seedId, { at: Date.now(), policy: saved });
    this.applyTriggerSettings(seedId, saved.settings);
    return {
      ...(await this.statusOf(seedId, saved)),
      exclusionsExpanded: expansion.problem === null,
      exclusionsExpandProblem: expansion.problem,
    };
  }

  private async withShardNodes(
    seedId: string,
    settings: PlacementSettings,
  ): Promise<{ settings: PlacementSettings; problem: string | null }> {
    if (settings.excludedShardIds.length === 0) return { settings, problem: null };
    try {
      const nodes = await withTimeout(
        this.registry.get(seedId).getClusterNodes(),
        SHARD_NODES_TIMEOUT_MS,
        `CLUSTER NODES did not answer within ${SHARD_NODES_TIMEOUT_MS / 1000} s`,
      );
      return {
        settings: {
          ...settings,
          excludedShardIds: excludedShardNodeIds(settings.excludedShardIds, nodes),
        },
        problem: null,
      };
    } catch (err) {
      return { settings, problem: err instanceof Error ? err.message : String(err) };
    }
  }

  async settingsOf(seedId: string): Promise<PlacementSettingsRead> {
    return settingsReadOf(await this.cachedPolicy(seedId));
  }

  private async storedPolicyOf(
    seedId: string,
  ): Promise<PlacementSettingsRead & { mode: PlacementMode }> {
    return this.policyReadOf(seedId, await this.readPolicy(seedId));
  }

  private policyReadOf(
    seedId: string,
    policy: PlacementPolicy | null,
  ): PlacementSettingsRead & { mode: PlacementMode } {
    return { ...settingsReadOf(policy), mode: this.modeOf(policy, seedId) };
  }

  async rebalancePolicyFor(seedId: string): Promise<RebalancePolicy> {
    const { settings, invalid } = await this.settingsOf(seedId);
    if (invalid && !invalid.exclusionsReadable)
      throw new PlacementPolicyUnreadableError(invalid.problems);
    return rebalancePolicyOf(settings, (await this.runner.budgetOf(seedId)).jobsUsed);
  }

  private async readPolicy(seedId: string): Promise<PlacementPolicy | null> {
    const generation = this.policyGeneration.get(seedId) ?? 0;
    const policy = await this.storage.getPlacementPolicy(seedId);
    if (
      this.registry.getConfig(seedId) &&
      (this.policyGeneration.get(seedId) ?? 0) === generation
    ) {
      this.policyCache.set(seedId, { at: Date.now(), policy });
      this.applyTriggerSettings(seedId, settingsReadOf(policy).settings);
    }
    this.warnInvalid(seedId, policy);
    return policy;
  }

  private applyTriggerSettings(seedId: string, settings: PlacementSettings): void {
    this.shardLoad?.setSustainMinutes(seedId, settings.sustainMinutes);
    this.triggers.configure(seedId, settings);
  }

  triggerOf(seedId: string, shardId: string, now = Date.now()): PlacementTriggerRead | null {
    if (!this.shardLoad) return null;
    return this.triggers.read(seedId, shardId, now, this.prometheus.shardLoadStalenessMs);
  }

  private warnInvalid(seedId: string, policy: PlacementPolicy | null): void {
    if (!policy?.invalid) {
      this.invalidWarned.delete(seedId);
      return;
    }
    const key = `${policy.version}:${policy.invalid.problems.join('; ')}`;
    if (this.invalidWarned.get(seedId) === key) return;
    this.invalidWarned.set(seedId, key);
    this.logger.warn(
      `The stored placement policy of ${seedId} (version ${policy.version}) does not validate: ${policy.invalid.problems.join('; ')}. ` +
        (policy.invalid.exclusionsReadable
          ? 'The fields it could not read use their defaults until it is saved again.'
          : 'Its exclusions cannot be read, so no slot moves are planned until it is saved again.'),
    );
  }

  private async cachedPolicy(seedId: string): Promise<PlacementPolicy | null> {
    const cached = this.policyCache.get(seedId);
    if (cached && Date.now() - cached.at < POLICY_CACHE_MS) return cached.policy;
    const pending = this.policyReads.get(seedId);
    if (pending) return pending;
    const read = this.readPolicy(seedId).finally(() => {
      if (this.policyReads.get(seedId) === read) this.policyReads.delete(seedId);
    });
    this.policyReads.set(seedId, read);
    return read;
  }

  private advancePolicy(seedId: string): void {
    this.policyGeneration.set(seedId, (this.policyGeneration.get(seedId) ?? 0) + 1);
  }

  async setMode(
    connectionId: string,
    mode: PlacementMode,
    actor?: ActivityActor,
    confirmName?: string,
  ): Promise<PlacementStatus> {
    if (!PLACEMENT_SETTABLE_MODES.includes(mode)) {
      throw new PlacementModeError(`The ${mode} mode is not available yet`);
    }
    const seedId = this.seedOf(connectionId);
    const support = await this.support(seedId);
    const state = support.modes[mode];
    if (!state.available) {
      const issue = support.issues.find((each) => each.reason === state.blockedBy);
      throw new PlacementModeError(issue?.detail ?? `The ${mode} mode is not supported here`, state.blockedBy);
    }
    const config = this.registry.getConfig(seedId);
    const current = await this.storage.getPlacementPolicy(seedId);
    const now = Date.now();
    let autoOptIn: PlacementAutoOptIn | null = null;
    if (mode === 'auto') {
      if (actor?.via !== 'session') {
        throw new PlacementModeError(AUTO_NEEDS_ADMIN);
      }
      if (!config || confirmName !== this.connectionNameOf(seedId)) {
        throw new PlacementModeError(AUTO_NEEDS_NAME);
      }
      autoOptIn = {
        userId: actor.userId,
        email: actor.email,
        at: now,
        policyVersion: current?.version ?? 0,
        host: config.host,
        port: config.port,
      };
    }
    const written = await this.storage.savePlacementMode({
      connectionId: seedId,
      mode,
      updatedAt: now,
      autoOptIn,
    });
    if (!written) throw new PlacementPolicyConflictError();
    const { policy: saved, replacedMode } = written;
    const from = replacedMode ?? this.modeOf(null, seedId);
    this.advancePolicy(seedId);
    this.policyCache.delete(seedId);
    if (from !== mode) {
      this.modeChanged(seedId, {
        from,
        to: mode,
        reason: 'admin',
        actor: actor
          ? {
              via: actor.via,
              userId: actor.userId,
              email: actor.via === 'anonymous' ? null : actor.email,
            }
          : { via: 'anonymous', userId: 'anonymous', email: null },
        detail: null,
      });
    }
    return this.statusOf(seedId, saved);
  }

  private connectionNameOf(seedId: string): string {
    return this.registry.getConfig(seedId)?.name || seedId;
  }

  private modeChanged(
    seedId: string,
    change: Omit<PlacementModeChangedData, 'connectionId' | 'timestamp' | 'instance'>,
  ): void {
    if (!this.webhooks) return;
    const config = this.registry.getConfig(seedId);
    this.webhooks
      .dispatchPlacementModeChanged({
        ...change,
        connectionId: seedId,
        timestamp: Date.now(),
        instance: { host: config?.host ?? '', port: config?.port ?? 0 },
      })
      .catch((err: unknown) => {
        this.logger.error(`Failed to dispatch placement.mode.changed for ${seedId}`, err);
      });
  }

  licenseTier(): string {
    return this.license?.getLicenseTier() ?? 'community';
  }

  async allowsRun(connectionId: string): Promise<boolean> {
    return (await this.runningMode(this.seedOf(connectionId))) !== 'observe';
  }

  async runRebalance(
    connectionId: string,
    shardId: string,
    confirmed: readonly ConfirmedMove[],
    actor: ActivityActor,
  ): Promise<RebalanceRunResult> {
    const seedId = this.seedOf(connectionId);
    const policy = await this.readPolicy(seedId);
    const mode = await this.runningMode(seedId, policy);
    if (mode === 'observe') {
      return { status: 'blocked', blockedBy: 'observe_mode' };
    }
    const { gate, read } = await this.gateAndRead(
      connectionId,
      {
        sourceShardId: shardId,
        targetShardIds: targetsOf(confirmed),
        moveCount: confirmed.length,
        moves: confirmed,
      },
      'approve',
      { policy: settingsReadOf(policy) },
    ).catch((err: unknown) => ({ gate: this.unreadableGate(connectionId, err), read: null }));
    if (!gate.allowed) {
      this.forgetGates(connectionId, [shardId, ...targetsOf(confirmed)]);
      return { status: 'blocked', blockedBy: 'gate', blockers: gate.blockers };
    }
    const { settings } = settingsReadOf(policy);
    const result = await this.runner.run(connectionId, shardId, confirmed, actor, {
      mode,
      settings,
      version: policy?.version ?? 0,
      pingBaseline: pingBaselineFrom(read?.nodeFacts ?? null, [shardId, ...targetsOf(confirmed)]),
    });
    await this.noteRefusal(seedId, result);
    return result;
  }

  private async noteRefusal(
    seedId: string,
    result: RebalanceRunResult | PlacementApproveResult | PlacementRollbackResult,
  ): Promise<void> {
    if (result.status !== 'refused' || !result.serverReply) return;
    const module = moduleRefusalOf(result.message);
    if (module) {
      // Publish before the topology read. A status read that finishes while
      // that read is in flight must already see the refusal, and must not
      // cache a verdict from before it. The topology is filled in afterwards
      // only while this same refusal still owns the entry.
      const entry: { module: string; topology: string | null } = { module, topology: null };
      this.moduleRefused.set(seedId, entry);
      this.supportCache.delete(seedId);
      this.supportReads.delete(seedId);
      // A later rejection of the read must not surface after the deadline wins.
      const reading = this.anomaly.readPlacementPrimaries(seedId).catch(() => null);
      try {
        const primaries = await withTimeout(
          reading,
          MODULE_REFUSAL_TOPOLOGY_MS,
          'reading the primaries of a module refusal timed out',
        );
        if (this.moduleRefused.get(seedId) === entry && primaries && primaries.length > 0) {
          entry.topology = topologyOf(primaries);
        }
      } catch {
        // A failed or timed-out read leaves no topology, and a later one must not fill that in.
      }
      return;
    } else if (isAclRefusal(result.message)) {
      this.aclDenied.set(seedId, null);
    } else {
      return;
    }
    this.supportCache.delete(seedId);
    this.supportReads.delete(seedId);
  }

  async listActions(
    connectionId: string,
    params: PlacementActionListParams,
  ): Promise<PlacementActionViewPage> {
    const page = await this.storage.listPlacementActions(this.seedOf(connectionId), params);
    const items = await this.runner.settledRollbacks(page.items);
    return { ...page, items: await this.withGates(connectionId, items) };
  }

  async getAction(
    connectionId: string,
    actionId: string,
  ): Promise<{ action: PlacementActionView; steps: PlacementStep[] } | null> {
    const read = await this.readAction(connectionId, actionId);
    if (!read) return null;
    const [settled] = await this.runner.settledRollbacks([read.action]);
    const [action] = await this.withGates(
      connectionId,
      [settled],
      new Map([[read.action.id, read.steps]]),
    );
    return { ...read, action };
  }

  private async readAction(
    connectionId: string,
    actionId: string,
  ): Promise<{ action: PlacementAction; steps: PlacementStep[] } | null> {
    const read = await this.storage.getPlacementAction(actionId);
    return read && read.action.connectionId === this.seedOf(connectionId) ? read : null;
  }

  private async withGates(
    connectionId: string,
    actions: PlacementAction[],
    known?: ReadonlyMap<string, PlacementStep[]>,
  ): Promise<PlacementActionView[]> {
    const proposed = actions.filter((action) => action.state === 'proposed');
    if (proposed.length === 0) return actions;
    const plans = proposed.map((action) => action.plan as RebalancePlan);
    const stepBytesOf = async (plan: RebalancePlan): Promise<number[]> => {
      const action = proposed[plans.indexOf(plan)];
      const steps =
        known?.get(action.id) ?? (await this.storage.getPlacementAction(action.id))?.steps;
      return (steps ?? []).map((step) => step.bytesEstimated);
    };
    const gates = await this.cachedGates(connectionId, plans, undefined, 'display', stepBytesOf);
    return actions.map((action) => {
      const index = proposed.indexOf(action);
      return index === -1 ? action : { ...action, gate: gates[index] };
    });
  }

  async approveAction(
    connectionId: string,
    actionId: string,
    confirmed: readonly ConfirmedMove[],
    request: PlacementRequest,
  ): Promise<PlacementApproveResult> {
    const read = await this.readAction(connectionId, actionId);
    if (!read) return { status: 'not_found' };
    const result = await this.approveRead(connectionId, read, confirmed, request);
    this.recordAction(
      'placement.action.approve',
      PLACEMENT_HTTP_STATUS[result.status],
      read.action,
      request,
    );
    return result;
  }

  private async approveRead(
    connectionId: string,
    proposal: { action: PlacementAction; steps: PlacementStep[] },
    confirmed: readonly ConfirmedMove[],
    request: PlacementRequest,
  ): Promise<PlacementApproveResult> {
    const refused = await this.runner.checkProposal(proposal, confirmed);
    if (refused) return refused;
    const { action } = proposal;
    const seedId = action.connectionId;
    const policy = await this.readPolicy(seedId);
    const mode = await this.runningMode(seedId, policy);
    if (mode !== 'approve') {
      return {
        status: 'blocked',
        blockedBy: 'gate',
        blockers: [await this.notApprovingBlocker(seedId, policy)],
      };
    }
    const targets = targetsOf(confirmed);
    const { gate, read } = await this.gateAndRead(
      connectionId,
      {
        sourceShardId: action.sourceShardId,
        targetShardIds: targets,
        moveCount: confirmed.length,
        moves: confirmed,
      },
      'approve',
      { policy: settingsReadOf(policy) },
    ).catch((err: unknown) => ({ gate: this.unreadableGate(connectionId, err), read: null }));
    if (!gate.allowed) {
      this.forgetGates(connectionId, [action.sourceShardId, ...targets]);
      return { status: 'blocked', blockedBy: 'gate', blockers: gate.blockers };
    }
    const { settings, version } = settingsReadOf(policy);
    const result = await this.runner.approve(
      action.id,
      confirmed,
      request.actor,
      request.source,
      {
        mode,
        settings,
        version,
        pingBaseline: pingBaselineFrom(read?.nodeFacts ?? null, [action.sourceShardId, ...targets]),
      },
      proposal,
    );
    await this.noteRefusal(seedId, result);
    return result;
  }

  private async notApprovingBlocker(
    seedId: string,
    policy: PlacementPolicy | null,
  ): Promise<PlacementBlocker> {
    if (this.modeOf(policy, seedId) !== 'approve') return NOT_APPROVE_MODE;
    const support = await this.support(seedId);
    const { blockedBy } = support.modes.approve;
    const issue = support.issues.find((each) => each.reason === blockedBy);
    if (!issue) return NOT_APPROVE_MODE;
    return {
      ...NOT_APPROVE_MODE,
      detail: `The cluster is set to Approve, but Approve is unavailable: ${issue.detail}`,
    };
  }

  async rejectAction(
    connectionId: string,
    actionId: string,
    request: PlacementRequest,
  ): Promise<PlacementRejectResult> {
    const read = await this.readAction(connectionId, actionId);
    if (!read) return { status: 'not_found' };
    const result = await this.runner.reject(actionId);
    this.recordAction(
      'placement.action.reject',
      PLACEMENT_HTTP_STATUS[result.status],
      read.action,
      request,
    );
    return result;
  }

  async cancelAction(
    connectionId: string,
    actionId: string,
    request: PlacementRequest,
  ): Promise<PlacementActionCancelResult> {
    const read = await this.readAction(connectionId, actionId);
    if (!read) return { status: 'not_found' };
    const result = await this.runner.cancelAction(actionId, request.actor);
    this.recordAction(
      'placement.action.cancel',
      PLACEMENT_HTTP_STATUS[result.status],
      read.action,
      request,
    );
    return result;
  }

  async previewRollback(connectionId: string, actionId: string): Promise<PlacementRollbackPreview> {
    if (!(await this.readAction(connectionId, actionId))) return { status: 'not_found' };
    return this.runner.previewRollback(actionId);
  }

  async rollbackAction(
    connectionId: string,
    actionId: string,
    request: PlacementRequest,
  ): Promise<PlacementRollbackResult> {
    const read = await this.getAction(connectionId, actionId);
    if (!read) return { status: 'not_found' };
    const result = await this.runner.rollbackAction(actionId, request.actor, request.source);
    this.recordAction(
      'placement.action.rollback',
      PLACEMENT_HTTP_STATUS[result.status],
      read.action,
      request,
    );
    await this.noteRefusal(read.action.connectionId, result);
    return result;
  }

  async pause(connectionId: string, request: PlacementRequest): Promise<PlacementStatus> {
    return this.setPaused(connectionId, true, request);
  }

  async resume(connectionId: string, request: PlacementRequest): Promise<PlacementStatus> {
    return this.setPaused(connectionId, false, request);
  }

  private async setPaused(
    connectionId: string,
    paused: boolean,
    request: PlacementRequest,
  ): Promise<PlacementStatus> {
    const seedId = this.seedOf(connectionId);
    const current = await this.storage.getPlacementPolicy(seedId);
    const now = Date.now();
    const { policy: saved, replacedPausedAt } = await this.storage.savePlacementPause({
      connectionId: seedId,
      pausedAt: paused ? now : null,
      updatedAt: now,
      modeIfNew: this.modeOf(current, seedId),
    });
    this.advancePolicy(seedId);
    this.policyCache.set(seedId, { at: Date.now(), policy: saved });
    this.record(request, {
      actor: request.actor,
      action: paused ? 'placement.paused' : 'placement.resumed',
      statusCode: 200,
      ip: request.ip,
      connectionId: seedId,
      targetType: 'connection',
      targetId: seedId,
      details: { pausedAt: saved.pausedAt ?? null },
    });
    if (paused && replacedPausedAt === null && saved.mode === 'auto') {
      const { via, userId, email } = request.actor;
      this.modeChanged(seedId, {
        from: 'auto',
        to: 'auto',
        reason: 'paused',
        actor: { via, userId, email: via === 'anonymous' ? null : email },
        detail: null,
      });
    }
    return this.statusOf(seedId, saved);
  }

  private async pauseAuto(seedId: string, jobName: string): Promise<boolean> {
    const now = Date.now();
    const saved = await this.storage.pausePlacementAuto({
      connectionId: seedId,
      pausedAt: now,
      updatedAt: now,
    });
    if (!saved) return false;
    this.advancePolicy(seedId);
    this.policyCache.set(seedId, { at: Date.now(), policy: saved });
    this.record(
      {},
      {
        actor: SYSTEM_PLACEMENT_ACTOR,
        action: 'placement.paused',
        statusCode: 200,
        ip: '',
        connectionId: seedId,
        targetType: 'connection',
        targetId: seedId,
        details: { pausedAt: saved.pausedAt ?? null, jobName },
      },
    );
    this.modeChanged(seedId, {
      from: 'auto',
      to: 'auto',
      reason: 'foreign_job',
      actor: SYSTEM_MODE_CHANGE_ACTOR,
      detail: `Auto paused: slot migration job ${jobName} is not ours.`,
    });
    return true;
  }

  recordFailure(request: PlacementRequest, failure: PlacementFailure): void {
    const seedId = this.clusterOf(failure.connectionId);
    this.record(request, {
      actor: request.actor,
      action: failure.action,
      statusCode: failure.statusCode,
      ip: request.ip,
      connectionId: seedId,
      targetType: failure.targetType,
      targetId: failure.targetType === 'connection' ? seedId : failure.targetId,
    });
  }

  private recordAction(
    name:
      | 'placement.action.approve'
      | 'placement.action.reject'
      | 'placement.action.cancel'
      | 'placement.action.rollback',
    statusCode: number,
    action: PlacementAction,
    request: PlacementRequest,
  ): void {
    const plan = action.plan as Partial<RebalancePlan> | null;
    const source = plan?.projection?.find((row) => row.role === 'source');
    const projected = (action.loadProjected as { projectedRatio?: number } | null)?.projectedRatio;
    this.record(request, {
      actor: request.actor,
      action: name,
      statusCode,
      ip: request.ip,
      connectionId: action.connectionId,
      targetType: 'placement_action',
      targetId: action.id,
      details: { before: source?.before.ratio ?? null, projected: projected ?? null },
    });
  }

  private record(
    request: Pick<PlacementRequest, 'recorded'>,
    input: Parameters<ActivityService['record']>[0],
  ): void {
    if (!this.activity) return;
    request.recorded?.();
    this.activity.record(input).catch((err: unknown) => {
      this.logger.warn(
        `Could not record ${input.action}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  async withPlacementBlocker(
    connectionId: string,
    shards: ServedHotShardDetail[],
  ): Promise<ServedHotShardDetail[]> {
    if (!shards.some((shard) => namesAPlan(shard.rebalance))) return shards;
    const mode = await this.readableMode(connectionId);
    if (mode === 'observe') {
      return shards.map((shard) =>
        namesAPlan(shard.rebalance) ? { ...shard, rebalance: undefined } : shard,
      );
    }
    if (mode !== null) {
      const runnable = shards.flatMap((shard) =>
        shard.rebalance?.kind === 'plan' && shard.rebalance.execution?.available === true
          ? [shard.rebalance]
          : [],
      );
      const gates = await this.cachedGates(connectionId, runnable);
      return shards.map((shard) => {
        const plan = shard.rebalance;
        const index = runnable.findIndex((each) => each === plan);
        if (plan?.kind !== 'plan' || index === -1) return shard;
        const gate = gates[index];
        const execution: RebalanceExecution = gate.allowed
          ? { available: true }
          : { available: false, blockedBy: 'gate' };
        return { ...shard, rebalance: { ...plan, execution, gate } };
      });
    }
    const execution: RebalanceExecution = { available: false };
    return shards.map((shard) =>
      shard.rebalance?.kind === 'plan' && shard.rebalance.execution?.available === true
        ? { ...shard, rebalance: { ...shard.rebalance, execution } }
        : shard,
    );
  }

  async gateFor(
    connectionId: string,
    subject: PlacementGateSubject,
    purpose: PlacementGatePurpose,
    options: PlacementGateOptions = {},
  ): Promise<PlacementGateResult> {
    return (await this.gateAndRead(connectionId, subject, purpose, options)).gate;
  }

  private async gateAndRead(
    connectionId: string,
    subject: PlacementGateSubject,
    purpose: PlacementGatePurpose,
    options: PlacementGateOptions = {},
  ): Promise<{ gate: PlacementGateResult; read: PlacementClusterRead }> {
    const seedId = this.seedOf(connectionId);
    const read = await readPlacementCluster(
      this.anomaly,
      seedId,
      [subject.sourceShardId, ...subject.targetShardIds],
      this.warnReadOf(seedId),
    );
    return { gate: await this.judgeGate(connectionId, subject, purpose, read, options), read };
  }

  private async judgeGate(
    connectionId: string,
    subject: PlacementGateSubject,
    purpose: PlacementGatePurpose,
    read: PlacementClusterRead,
    { now = Date.now(), policy, churn, ...options }: PlacementGateOptions = {},
  ): Promise<PlacementGateResult> {
    const seedId = this.seedOf(connectionId);
    const [{ settings, invalid, paused, autoOptIn }, support, recent] = await Promise.all([
      policy ?? this.settingsOf(seedId),
      this.readOnlySupport(seedId),
      this.recentActionsOf(seedId, now),
    ]);
    const quarantined = recent === null ? null : quarantinedShardIds(recent, now);
    const staleClients = recent === null ? null : staleClientsOf(recent, now);
    const elsewhere = purpose === 'auto' ? this.autoElsewhere(seedId, autoOptIn) : null;
    const churnSlots =
      subject.moves && purpose !== 'rollback'
        ? (churn ?? (await this.churnSlots(seedId, subject.moves, settings, now)))
        : null;
    const facts = placementGateFactsOf(
      read,
      this.epochs,
      seedId,
      {
        budget: await this.runner.budgetOf(seedId, now),
        paused: paused === true,
        supported: support.modes[purpose === 'auto' ? 'auto' : 'recommend'].available,
        sourceShardId: subject.sourceShardId,
        targetShardIds: [...subject.targetShardIds],
        moveCount: subject.moveCount,
        moveBytes: subject.moveBytes ?? 0,
        ...(subject.incomingBytes ? { incomingBytes: { ...subject.incomingBytes } } : {}),
        sourceTriggerFiredAt:
          options.sourceTriggerFiredAt !== undefined
            ? options.sourceTriggerFiredAt
            : (this.triggerOf(seedId, subject.sourceShardId, now)?.firedAt ?? null),
        quarantinedShardIds: quarantined ?? [],
        churnSlots,
        movedShardIds: this.runner.movedShardsSince(seedId, now - PLACEMENT_EPOCH_WINDOW_MS),
        actionMoves: options.actionId ? this.runner.movesOf(seedId, options.actionId) : [],
      },
      now,
    );
    const unreadable = [
      ...facts.unreadable,
      ...(invalid ? ['the placement policy'] : []),
      ...(quarantined === null ? ['the recent placement actions'] : []),
    ];
    const { exportBuffer, historyUnreadable } = await this.exportBufferOf(
      seedId,
      subject,
      read,
      now,
    );
    const gate = placementGate(
      {
        ...facts,
        unreadable: historyUnreadable ? [...unreadable, 'the slot move history'] : unreadable,
        exportBuffer,
        staleClients,
      },
      settings,
      now,
      purpose,
    );
    return elsewhere
      ? { ...gate, allowed: false, blockers: [elsewhere, ...gate.blockers] }
      : gate;
  }

  private async exportBufferOf(
    seedId: string,
    subject: PlacementGateSubject,
    read: PlacementClusterRead,
    now: number,
  ): Promise<{ exportBuffer: PlacementExportFacts | null; historyUnreadable: boolean }> {
    if (!subject.moves) return { exportBuffer: null, historyUnreadable: false };
    const sourceId = subject.sourceShardId;
    const sourceAddr =
      read.nodeFacts?.nodes.find((node) => node.id === sourceId)?.address ?? sourceId;
    const [limit, writeStream, rateSteps, history] = await Promise.all([
      this.anomaly.readExportLimit(seedId, sourceId),
      this.anomaly.readReplicationRate(seedId, sourceId),
      this.rateStepsOf(seedId, now),
      this.overrunsOf(seedId, now),
    ]);
    const failed = history.steps
      .filter(
        (step) =>
          step.job?.exportOverrun !== undefined &&
          (step.job.exportOverrun.evidence === 'counter' ||
            step.job.exportOverrun.evidence === 'peak') &&
          step.sourceNodeId === sourceId &&
          step.endedAt !== null &&
          step.endedAt >= now - PLACEMENT_EXPORT_OVERRUN_HOLD_MS,
      )
      .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))[0];
    const overrun = failed?.job?.exportOverrun;
    const exportBuffer: PlacementExportFacts = {
      sourceAddr,
      sourceShardId: sourceId,
      limit,
      sourceWriteBytesPerSecond: writeStream,
      ...(writeStream === null && this.anomaly.writeStreamUnavailable(seedId, sourceId)
        ? { sourceWriteStreamUnavailable: true }
        : {}),
      rate: exportRateOf(rateSteps),
      overrun:
        failed && overrun
          ? {
              at: failed.endedAt ?? now,
              hardBytes: overrun.hardBytes,
              softBytes: overrun.softBytes,
              softSeconds: overrun.softSeconds,
              peakBytes: overrun.peakBytes,
            }
          : null,
      moves: subject.moves.map((move, index) => ({
        targetShardId: move.targetShardId,
        slots: slotsOf(move.ranges).length,
        bytes:
          subject.moveBytesEach?.[index] ??
          (subject.moves?.length === 1 ? (subject.moveBytes ?? null) : null),
        writeBytesPerSecond: this.anomaly.slotBytesInOf(seedId, sourceId, move.ranges),
      })),
    };
    return { exportBuffer, historyUnreadable: history.unreadable };
  }

  /** Steps of the newest 20 started actions of the last 24 hours, for the snapshot rate only. */
  private async rateStepsOf(seedId: string, now: number): Promise<PlacementStep[]> {
    const revision = this.runner.revisionOf(seedId);
    const cached = this.rateSteps.get(seedId);
    const recent =
      cached && cached.revision === revision && Math.abs(now - cached.at) < GATE_CACHE_MS
        ? cached
        : { at: now, revision, read: this.readRateSteps(seedId, now) };
    if (recent !== cached) this.rateSteps.set(seedId, recent);
    return recent.read;
  }

  private async readRateSteps(seedId: string, now: number): Promise<PlacementStep[]> {
    try {
      const actions = await this.recentActionsOf(seedId, now);
      if (actions === null) return [];
      const newest = actions
        .filter((action) => action.startedAt !== null)
        .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
        .slice(0, 20);
      const stored = await Promise.all(
        newest.map((action) => this.storage.getPlacementAction(action.id)),
      );
      return stored.flatMap((each) => each?.steps ?? []);
    } catch (err) {
      this.logger.warn(
        `Could not read the recent placement steps of ${seedId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  }

  /**
   * Steps of every action that ended in a failure in the last 24 hours, so an overrun hold does not
   * depend on how many newer actions there are. `unreadable` when one of them could not be read.
   */
  private async overrunsOf(
    seedId: string,
    now: number,
  ): Promise<{ steps: PlacementStep[]; unreadable: boolean }> {
    const revision = this.runner.revisionOf(seedId);
    const cached = this.overrunSteps.get(seedId);
    const recent =
      cached && cached.revision === revision && Math.abs(now - cached.at) < GATE_CACHE_MS
        ? cached
        : { at: now, revision, read: this.readOverrunSteps(seedId, now) };
    if (recent !== cached) this.overrunSteps.set(seedId, recent);
    const read = await recent.read;
    if (read.unreadable && this.overrunSteps.get(seedId) === recent) this.overrunSteps.delete(seedId);
    return read;
  }

  private async readOverrunSteps(
    seedId: string,
    now: number,
  ): Promise<{ steps: PlacementStep[]; unreadable: boolean }> {
    // By end time: a long-running or late-approved action can be older than the window.
    const failed: PlacementAction[] = [];
    try {
      let cursor: string | undefined;
      do {
        const page = await this.storage.listPlacementActions(seedId, {
          openOrEndedFrom: now - PLACEMENT_EXPORT_OVERRUN_HOLD_MS,
          limit: 200,
          cursor,
        });
        failed.push(...page.items.filter((action) => EXPORT_FAILED_STATES.has(action.state)));
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined);
    } catch (err) {
      this.logger.warn(
        `Could not list the ended placement actions of ${seedId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { steps: [], unreadable: true };
    }
    const steps: PlacementStep[] = [];
    let unreadable = false;
    await Promise.all(
      failed.map(async (action) => {
        try {
          const stored = await this.storage.getPlacementAction(action.id);
          if (stored) steps.push(...stored.steps);
        } catch (err) {
          unreadable = true;
          this.logger.warn(
            `Could not read placement action ${action.id} of ${seedId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }),
    );
    return { steps, unreadable };
  }

  private autoElsewhere(
    seedId: string,
    optIn: PlacementAutoOptIn | null | undefined,
  ): PlacementGateResult['blockers'][number] | null {
    const config = this.registry.getConfig(seedId);
    if (!config || !optIn || (optIn.host === config.host && optIn.port === config.port)) {
      return null;
    }
    return {
      kind: 'mode',
      scope: 'cluster',
      detail: `Auto was turned on for ${optIn.host}:${optIn.port}, and this monitor connects to ${config.host}:${config.port}, so it holds the Auto steps.`,
    };
  }

  private async recentActionsOf(seedId: string, now: number): Promise<PlacementAction[] | null> {
    const revision = this.runner.revisionOf(seedId);
    const cached = this.recentActions.get(seedId);
    const recent =
      cached && cached.revision === revision && Math.abs(now - cached.at) < GATE_CACHE_MS
        ? cached
        : { at: now, revision, read: this.readRecentActions(seedId, now) };
    if (recent !== cached) this.recentActions.set(seedId, recent);
    const actions = await recent.read;
    if (actions === null) {
      if (this.recentActions.get(seedId) === recent) this.recentActions.delete(seedId);
      return null;
    }
    return actions;
  }

  private async readRecentActions(seedId: string, now: number): Promise<PlacementAction[] | null> {
    const actions = new Map<string, PlacementAction>();
    const since =
      now -
      Math.max(PLACEMENT_QUARANTINE_MS, PLACEMENT_STALE_CLIENTS_MS, PLACEMENT_BREAKER_WINDOW_MS);
    try {
      for (const params of [{ from: since }, { verifiedFrom: since }]) {
        let cursor: string | undefined;
        do {
          const page = await this.storage.listPlacementActions(seedId, {
            ...params,
            limit: 200,
            cursor,
          });
          for (const action of page.items) actions.set(action.id, action);
          cursor = page.nextCursor ?? undefined;
        } while (cursor !== undefined);
      }
    } catch (err) {
      this.logger.warn(
        `Could not read the recent placement actions of ${seedId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
    return [...actions.values()];
  }

  private async churnSlots(
    seedId: string,
    moves: readonly ConfirmedMove[],
    settings: PlacementSettings,
    now: number,
  ): Promise<{ cooldown: number; noReturn: number }> {
    const { cooldown, noReturn } = await this.runner.cooldownOf(seedId, settings, now);
    const counted = { cooldown: 0, noReturn: 0 };
    for (const move of moves) {
      for (const slot of slotsOf(move.ranges)) {
        if (cooldown.has(slot)) counted.cooldown += 1;
        else if (noReturn.get(slot)?.has(move.targetShardId)) counted.noReturn += 1;
      }
    }
    return counted;
  }

  private cachedGates(
    connectionId: string,
    plans: readonly RebalancePlan[],
    policy?: PlacementSettingsRead,
    slot: 'run' | 'display' = 'run',
    stepBytesOf?: (plan: RebalancePlan) => Promise<number[]>,
    purpose: 'approve' | 'auto' = 'approve',
  ): Promise<PlacementGateResult[]> {
    const ttlMs = slot === 'display' ? DISPLAY_GATE_CACHE_MS : GATE_CACHE_MS;
    const now = Date.now();
    const sameVersion = (version: number | null) =>
      policy === undefined || version === policy.version;
    const known = (plan: RebalancePlan): Promise<PlacementGateResult> | null => {
      const key = this.gateKeyFor(connectionId, plan);
      const cacheKey = gateCacheKey(connectionId, plan, slot, purpose);
      const cached = this.gateCache.get(cacheKey);
      if (cached && cached.key === key && sameVersion(cached.version) && now - cached.at < ttlMs) {
        return Promise.resolve(cached.gate);
      }
      const reading = this.gateReads.get(cacheKey);
      return reading && reading.key === key && sameVersion(reading.version) ? reading.read : null;
    };
    const gates = plans.map(known);
    const missing = plans.filter((_, index) => gates[index] === null);
    if (missing.length === 0) return Promise.all(gates as Promise<PlacementGateResult>[]);
    const clusterId = this.clusterOf(connectionId);
    const cluster = readPlacementCluster(
      this.anomaly,
      clusterId,
      missing.flatMap((plan) => [plan.sourceShardId, ...targetsOf(plan.moves)]),
      this.warnReadOf(clusterId),
    );
    return Promise.all(
      plans.map(
        (plan, index) =>
          gates[index] ??
          this.gateFromCluster(connectionId, plan, cluster, policy, slot, stepBytesOf, purpose),
      ),
    );
  }

  private gateFromCluster(
    connectionId: string,
    plan: RebalancePlan,
    cluster: Promise<PlacementClusterRead>,
    policy: PlacementSettingsRead | undefined,
    slot: 'run' | 'display',
    stepBytesOf?: (plan: RebalancePlan) => Promise<number[]>,
    purpose: 'approve' | 'auto' = 'approve',
  ): Promise<PlacementGateResult> {
    const key = this.gateKeyFor(connectionId, plan);
    const cacheKey = gateCacheKey(connectionId, plan, slot, purpose);
    const subject: PlacementGateSubject = {
      sourceShardId: plan.sourceShardId,
      targetShardIds: targetsOf(plan.moves),
      moveCount: plan.moves.length,
      moves: plan.moves.map(({ targetShardId, ranges }) => ({ targetShardId, ranges })),
    };
    const shardIds = [subject.sourceShardId, ...subject.targetShardIds];
    const owns = () => this.gateReads.get(cacheKey)?.read === read;
    const read = Promise.all([
      cluster,
      policy ?? this.settingsOf(this.seedOf(connectionId)),
      stepBytesOf?.(plan) ?? [],
    ])
      .then(async ([shared, used, stepBytes]) => {
        const moveBytes =
          stepBytes.find(
            (bytes) => placementMoveTooBig(bytes, used.settings, purpose === 'auto') !== null,
          ) ?? stepBytes[0];
        const gate = await this.judgeGate(
          connectionId,
          {
            ...subject,
            moveBytes,
            // `stepBytes` is in `plan.moves` order, as `subject.moves` is.
            moveBytesEach: stepBytes.length === plan.moves.length ? stepBytes : undefined,
          },
          purpose,
          shared,
          { policy: used },
        );
        if (owns()) {
          this.gateCache.set(cacheKey, {
            at: Date.now(),
            key,
            shardIds,
            version: used.version,
            gate,
          });
        }
        return gate;
      })
      .catch((err: unknown): PlacementGateResult => {
        if (owns()) this.gateCache.delete(cacheKey);
        return this.unreadableGate(connectionId, err);
      })
      .finally(() => {
        if (this.gateReads.get(cacheKey)?.read === read) this.gateReads.delete(cacheKey);
      });
    this.gateReads.set(cacheKey, { key, shardIds, version: policy?.version ?? null, read });
    return read;
  }

  private unreadableGate(connectionId: string, err: unknown): PlacementGateResult {
    this.warnSparingly(
      `${connectionId}\u0000gate`,
      `Could not run the placement safety checks of ${connectionId}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return unreadableGate();
  }

  private warnReadOf(connectionId: string): (message: string, read: string) => void {
    return (message, read) => this.warnSparingly(`${connectionId}\u0000${read}`, message);
  }

  private warnSparingly(key: string, message: string): void {
    const now = Date.now();
    const last = this.warnedAt.get(key);
    if (last !== undefined && now - last < WARN_EVERY_MS) return;
    this.warnedAt.set(key, now);
    this.logger.warn(message);
  }

  private forgetGates(connectionId: string, shardIds: readonly string[]): void {
    const cluster = this.clusterOf(connectionId);
    for (const cache of [this.gateCache, this.gateReads]) {
      for (const [cacheKey, entry] of cache) {
        const [listedThrough] = cacheKey.split('\u0000');
        if (
          entry.shardIds.some((shardId) => shardIds.includes(shardId)) &&
          this.clusterOf(listedThrough) === cluster
        ) {
          cache.delete(cacheKey);
        }
      }
    }
  }

  private gateKeyFor(connectionId: string, plan: RebalancePlan): string {
    return `${this.policyGeneration.get(this.clusterOf(connectionId)) ?? 0}\u0000${gateKeyOf(plan)}`;
  }

  private clusterOf(connectionId: string): string {
    return this.registry.getConfig(connectionId)?.membership?.seedId ?? connectionId;
  }

  private seedOf(connectionId: string): string {
    const config = this.registry.getConfig(connectionId);
    if (!config) throw new NotFoundException(`Connection ${connectionId} not found`);
    return config.membership?.seedId ?? connectionId;
  }

  private freshSample(seedId: string): ShardLoadSample | null {
    const sample = this.shardLoad?.getLatest(seedId) ?? null;
    if (!sample) return null;
    return Date.now() - sample.timestamp <= this.prometheus.shardLoadStalenessMs ? sample : null;
  }

  private async readableMode(connectionId: string): Promise<PlacementMode | null> {
    try {
      return await this.runningMode(this.seedOf(connectionId));
    } catch {
      return null;
    }
  }

  private async runningMode(
    seedId: string,
    policy?: PlacementPolicy | null,
  ): Promise<PlacementMode> {
    const stored = policy === undefined ? await this.storage.getPlacementPolicy(seedId) : policy;
    const mode = this.modeOf(stored, seedId);
    if (mode === 'observe') return 'observe';
    const support =
      mode === 'recommend' ? await this.readOnlySupport(seedId) : await this.support(seedId);
    return effectiveModeOf(mode, this.supportHere(seedId, stored, support));
  }

  private supportHere(
    seedId: string,
    policy: PlacementPolicy | null,
    support: PlacementSupport,
  ): PlacementSupport {
    const config = this.registry.getConfig(seedId);
    if (policy?.mode !== 'auto' || !config) return support;
    return autoSupportHere(support, policy.autoOptIn, config.host, config.port);
  }

  private slotMigrationOn(): boolean {
    return String(this.config.get('BETTERDB_SLOT_MIGRATION')) === 'true';
  }

  private async readOnlySupport(seedId: string): Promise<PlacementSupport> {
    const cached = this.freshSupport(seedId);
    if (cached) return cached;
    return this.judge(seedId, false);
  }

  private modeOf(policy: PlacementPolicy | null, seedId: string): PlacementMode {
    if (policy) return policy.mode;
    return this.memoryStorage() && this.clusterEnabled(seedId) ? 'recommend' : PLACEMENT_DEFAULT_MODE;
  }

  private clusterEnabled(seedId: string): boolean {
    if (!this.registry.getConfig(seedId)) return false;
    try {
      return this.registry.get(seedId).getCapabilities().clusterEnabled === true;
    } catch {
      return false;
    }
  }

  private memoryStorage(): boolean {
    return String(this.config.get('STORAGE_TYPE') ?? 'memory') === 'memory';
  }

  private async support(seedId: string): Promise<PlacementSupport> {
    this.forgetRemovedConnections();
    const cached = this.freshSupport(seedId);
    if (cached) return cached;
    const inFlight = this.supportReads.get(seedId);
    if (inFlight) return inFlight;
    const read = this.judge(seedId, true).finally(() => {
      if (this.supportReads.get(seedId) === read) this.supportReads.delete(seedId);
    });
    this.supportReads.set(seedId, read);
    return read;
  }

  private freshSupport(seedId: string): PlacementSupport | null {
    const cached = this.supportCache.get(seedId);
    if (!cached || Date.now() - cached.at >= SUPPORT_CACHE_MS) return null;
    return cached.licenceSettled === this.licenceSettled() &&
      cached.autoEntitled === this.autoEntitled()
      ? cached.support
      : null;
  }

  private forgetRemovedConnections(): void {
    for (const cache of [
      this.supportCache,
      this.supportReads,
      this.aclDenied,
      this.moduleRefused,
      this.policyCache,
      this.policyGeneration,
      this.invalidWarned,
      this.clusterNodes,
    ]) {
      for (const seedId of cache.keys()) {
        if (!this.registry.getConfig(seedId)) cache.delete(seedId);
      }
    }
    for (const seedId of this.triggers.seeds()) {
      if (!this.registry.getConfig(seedId)) this.triggers.forget(seedId);
    }
    for (const connectionId of this.epochs.seeds()) {
      if (!this.registry.getConfig(connectionId)) this.epochs.forget(connectionId);
    }
    for (const cache of [this.gateCache, this.gateReads, this.warnedAt, this.recentActions]) {
      for (const cacheKey of cache.keys()) {
        if (!this.registry.getConfig(cacheKey.split('\u0000')[0])) cache.delete(cacheKey);
      }
    }
  }

  private noteTopology(seedId: string, primaries: PlacementPrimaryRead[] | null): boolean {
    if (!this.aclDenied.has(seedId)) return false;
    if (!primaries || primaries.length === 0) return true;
    const topology = topologyOf(primaries);
    const deniedAt = this.aclDenied.get(seedId);
    if (deniedAt === null) {
      this.aclDenied.set(seedId, topology);
      return true;
    }
    if (deniedAt === topology) return true;
    this.aclDenied.delete(seedId);
    return false;
  }

  private noteModules(seedId: string, primaries: PlacementPrimaryRead[] | null): string | null {
    const refused = this.moduleRefused.get(seedId);
    if (!refused) return null;
    if (!primaries || primaries.length === 0) return refused.module;
    // Drop the refusal only when every checked primary reports no blocking
    // module. A read that still names one, or that failed on a primary that
    // owns slots, keeps it. A primary that owns no slots does not: one whose
    // modules could not be read is left out as a target, and one that is down
    // was not read at all. Either way a refusal stored with no topology can
    // still clear.
    const clean = primaries.every((primary) => {
      const modules = primary.modulesBlockingMigration;
      if (modules == null) return primary.ownsNoSlots === true;
      return modules.length === 0;
    });
    if (clean) {
      this.moduleRefused.delete(seedId);
      return null;
    }
    // No topology was stored with the refusal. Do not attach this read's
    // primaries to it: they may not be the ones the move was refused on.
    if (refused.topology === null) return refused.module;
    if (refused.topology === topologyOf(primaries)) return refused.module;
    this.moduleRefused.delete(seedId);
    return null;
  }

  private async judge(seedId: string, readPrimaries: boolean): Promise<PlacementSupport> {
    const licenceSettled = this.licenceSettled();
    const autoEntitled = this.autoEntitled();
    // A move can be refused while this read is in flight. The refusal stored
    // then is newer than these primaries, so this read must not clear it or
    // cache a verdict from before it.
    const refusedAtStart = this.moduleRefused.get(seedId);
    const config = this.registry.getConfig(seedId);
    const client = this.registry.get(seedId);
    let clusterEnabled: boolean;
    let clusterUnread: boolean;
    try {
      const capabilities = client.getCapabilities();
      clusterEnabled = capabilities.clusterEnabled === true;
      clusterUnread = !clusterEnabled && capabilities.clusterProbeFailed === true;
    } catch {
      return judgeUnconnectedPlacement();
    }
    const dialed = dialsDataNodes(config);
    const [clusterWide, primaries] = clusterEnabled
      ? await Promise.all([
          this.clusterMetrics?.usesClusterWideSlotStats(seedId) ?? Promise.resolve(true),
          dialed && readPrimaries
            ? this.anomaly.readPlacementPrimaries(seedId)
            : Promise.resolve(null),
        ])
      : [true, null];
    const managedBuild = primaries?.find((primary) => isManagedProviderBuild(primary.serverInfo));
    const refusedNow = this.moduleRefused.get(seedId);
    const refusalMoved = refusedNow !== refusedAtStart;
    const support = judgePlacementSupport({
      clusterEnabled,
      clusterUnread,
      managedProvider: managedPlacementProvider(config?.host, managedBuild?.serverInfo),
      clusterWideView: clusterWide !== false,
      slotStats:
        this.prometheus.collectsClusterSlotStats(seedId, client) &&
        this.shardLoad?.reportsUsage(seedId) !== false,
      dialsDataNodes: dialed,
      primaries,
      aclDenied: readPrimaries ? this.noteTopology(seedId, primaries) : this.aclDenied.has(seedId),
      moduleRefused:
        readPrimaries && !refusalMoved
          ? this.noteModules(seedId, primaries)
          : (refusedNow?.module ?? null),
      slotMigrationFlag: this.slotMigrationOn(),
      memoryStorage: this.memoryStorage(),
      signIn: this.workspace?.enabled === true,
      cloud: this.workspace?.mode === 'cloud',
      autoFlag: String(this.config.get('BETTERDB_PLACEMENT_AUTO')) === 'true',
      autoEntitled,
    });
    if (
      readPrimaries &&
      !refusalMoved &&
      !support.issues.some((issue) => issue.reason === 'not_connected')
    ) {
      this.supportCache.set(seedId, { at: Date.now(), support, licenceSettled, autoEntitled });
    }
    return support;
  }
}

function namesAPlan(rebalance: ServedHotShardDetail['rebalance']): boolean {
  if (rebalance?.kind === 'plan') return true;
  return (
    rebalance?.kind === 'no_plan' &&
    (rebalance.reason === 'covered_by_other_plan' ||
      rebalance.reason === 'conflicts_with_other_plan')
  );
}

function topologyOf(primaries: readonly PlacementPrimaryRead[]): string {
  return primaries
    .map((primary) => primary.address)
    .sort()
    .join(',');
}

function targetsOf(moves: readonly { targetShardId: string }[]): string[] {
  return [...new Set(moves.map((move) => move.targetShardId))];
}

const AUTO_HISTORY_UNREAD =
  'Auto starts nothing on this pass: the recent placement actions could not be read to check the circuit breaker.';

const autoDropUnsaved = (detail: string) =>
  `Auto starts nothing until it is dropped to Approve, which could not be saved and is tried again on the next pass: ${detail}`;

function sizedGate(
  sized: { stepBytes: number[] | null; fits: boolean },
  gate: PlacementGateResult,
): PlacementGateResult {
  const read = sized.stepBytes === null ? unreadableGate() : gate;
  return sized.fits ? read : withNoRoom(read);
}

function withNoRoom(gate: PlacementGateResult): PlacementGateResult {
  if (gate.blockers.some((blocker) => blocker.kind === 'budget')) return gate;
  return {
    ...gate,
    allowed: false,
    blockers: [{ kind: 'budget', scope: 'cluster', detail: AUTO_NO_ROOM }, ...gate.blockers],
  };
}

function withEmptyPrimaries(
  sample: ShardLoadSample,
  nodes: readonly ClusterNode[] | undefined,
): ShardLoadSample {
  if (!nodes) return sample;
  const listed = new Set(sample.shards.map((shard) => shard.nodeId));
  const empty = nodes.filter(
    (node) =>
      node.flags.includes('master') &&
      node.slots.length === 0 &&
      !listed.has(node.id) &&
      clusterNodeState(node.flags) === 'healthy',
  );
  if (empty.length === 0) return sample;
  return {
    ...sample,
    shards: [
      ...sample.shards,
      ...empty.map((node) => ({
        nodeId: node.id,
        address: node.address.split('@')[0],
        slotCount: 0,
        measuredSlots: 0,
        cpuUsecPerSecond: 0,
        sustainCpuUsecPerSecond: 0,
        baselineCpuUsecPerSecond: 0,
        sustainReset: false,
        networkBytesInPerSecond: 0,
        networkBytesOutPerSecond: 0,
        cpuShare: null,
        networkShare: null,
      })),
    ],
  };
}

function unreadableGate(): PlacementGateResult {
  return {
    allowed: false,
    blockers: [{ kind: 'unknown', scope: 'cluster', detail: 'Could not run the safety checks.' }],
    warnings: [],
  };
}

function gateKeyOf(plan: RebalancePlan): string {
  return JSON.stringify(plan.moves.map((move) => [move.targetShardId, move.ranges]));
}

function effectiveModeOf(mode: PlacementMode, support: PlacementSupport): PlacementMode {
  const ladder = PLACEMENT_MODES.slice(0, PLACEMENT_MODES.indexOf(mode) + 1).reverse();
  return ladder.find((each) => support.modes[each].available) ?? 'observe';
}
