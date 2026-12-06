import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import {
  DEFAULT_SCALE_RECOMMENDATION_SETTINGS,
  Feature,
  SCALE_FORECAST_FIT_MS,
  SCALE_SAMPLE_RETENTION_MS,
  WEBHOOK_EVENTS_PRO_SERVICE,
  parseScaleRecommendationSettings,
  scaleRecommendationPath,
  type ClusterLoadTotal,
  type ConnectionStatus,
  type IWebhookEventsProService,
  type PlacementSupportReason,
  type ScaleEvaluation,
  type ScaleNotSupportedReason,
  type ScaleRecommendation,
  type ScaleRecommendationClearedReason,
  type ScaleRecommendationCommunityView,
  type ScaleRecommendationSettings,
  type ScaleRecommendationView,
  type ScaleSnoozeDays,
  type ScaleRecommendationWebhookData,
} from '@betterdb/shared';
import type { StoragePort } from '@app/common/interfaces/storage-port.interface';
import { ConnectionRegistry } from '@app/connections/connection-registry.service';
import { dialsDataNodes } from '@app/connections/data-node-reach';
import { ClusterDiscoveryService } from '@app/cluster/cluster-discovery.service';
import { ClusterIdentityService } from '@app/cluster/cluster-identity.service';
import { ClusterMetricsService } from '@app/cluster/cluster-metrics.service';
import { ShardLoadService } from '@app/cluster/shard-load.service';
import type { ShardLoadSample } from '@app/cluster/shard-load';
import { isElastiCacheServerlessHost } from '@app/monitor/provider-detector';
import { LicenseService } from '@proprietary/licenses';
import { PlacementService } from '../placement/placement.service';
import {
  DEFAULT_REBALANCE_POLICY,
  planRebalance,
  type RebalancePolicy,
  type RebalanceShard,
} from '../anomaly-detection/rebalance-planner';
import { ScaleCollector } from './scale-collector';
import { DialingNodeReader, type ScaleNodeReader } from './scale-node-reader';
import {
  NO_SLOT_MOVES,
  evaluateScale,
  notSupportedEvaluation,
  scaleSeriesOf,
  type ScalePinnedSlots,
  type ScaleSlotMoveFacts,
  type ScaleSlotStatsFacts,
} from './scale-evaluator';
import {
  advanceScaleRecommendation,
  clearScaleRecommendation,
  followActedOn,
  judgeActedOn,
  snoozeScaleRecommendation,
  type ScaleLifetimeEvent,
} from './scale-lifetime';
import { scaleClearedMessage, scaleRecommendedMessage } from './scale-text';

const TICK_INTERVAL_MS = 60_000;
const PRUNE_INTERVAL_MS = 60 * 60_000;
const TOTALS_REFRESH_MS = 10 * 60_000;
// A shard load sample older than this no longer describes the cluster.
const SHARD_LOAD_FRESH_MS = 2 * 60_000;
const HISTORY_LIMIT = 50;
// Placement reasons that mean moving slots cannot be done here, even though placement
// can still show a plan: a managed service, or a server that cannot move slots.
const SLOT_MOVE_BLOCKERS: readonly PlacementSupportReason[] = [
  'provider_managed',
  'server_version',
  'copy_only',
];

export class ScaleSettingsError extends Error {
  constructor(readonly errors: string[]) {
    super(`The scaling recommendation settings are not valid: ${errors.join('; ')}`);
  }
}

export class ScaleRecommendationNotOpen extends Error {
  constructor() {
    super('This cluster has no open scaling recommendation.');
  }
}

type WebhookPort = Pick<
  IWebhookEventsProService,
  'dispatchScaleRecommended' | 'dispatchScaleRecommendationCleared'
>;

@Injectable()
export class ScaleRecommendationService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ScaleRecommendationService.name);
  private interval: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private lastPruneAt = 0;
  private readonly collector: ScaleCollector | null;
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly totals = new Map<string, { at: number; totals: ClusterLoadTotal[] }>();
  // The reason last stored for a connection that is not supported, so a standalone
  // server is not written again every minute.
  private readonly unsupportedSaved = new Map<string, ScaleNotSupportedReason>();

  constructor(
    @Inject('STORAGE_CLIENT') private readonly storage: StoragePort,
    private readonly registry: ConnectionRegistry,
    @Optional() discovery?: ClusterDiscoveryService,
    @Optional() private readonly clusterMetrics?: ClusterMetricsService,
    @Optional() private readonly shardLoad?: ShardLoadService,
    @Optional() private readonly placement?: PlacementService,
    @Optional() private readonly clusterIdentity?: ClusterIdentityService,
    @Optional() private readonly license?: LicenseService,
    @Optional()
    @Inject(WEBHOOK_EVENTS_PRO_SERVICE)
    private readonly webhooks?: WebhookPort,
    @Optional() private readonly config?: ConfigService,
    @Optional() @Inject('SCALE_NODE_READER') reader?: ScaleNodeReader,
  ) {
    const nodeReader = reader ?? (discovery ? new DialingNodeReader(discovery) : null);
    this.collector = nodeReader ? new ScaleCollector(nodeReader) : null;
  }

  onModuleInit(): void {
    this.interval = setInterval(() => void this.tick(), TICK_INTERVAL_MS);
  }

  onModuleDestroy(): void {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }

  // The cluster id is the seed connection id in the first version. Everything that keys
  // scaling data goes through here, so agent connections can derive it another way.
  clusterIdOf(connectionId: string): string {
    return this.registry.getConfig(connectionId)?.membership?.seedId ?? connectionId;
  }

  licensed(): boolean {
    return this.license ? this.license.hasFeature(Feature.SCALING_RECOMMENDATION) : true;
  }

  // Collection and evaluation run on every tier; only the reads and the webhooks are Pro.
  async tick(now: number = Date.now()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const clusters = this.registry.list().filter((connection) => !connection.membership);
      for (const connection of clusters) {
        await this.processCluster(connection, now);
      }
      this.forgetRemoved(clusters.map((connection) => connection.id));
      if (now - this.lastPruneAt >= PRUNE_INTERVAL_MS) {
        this.lastPruneAt = now;
        await this.storage.pruneOldClusterNodeLoadSamples(now - SCALE_SAMPLE_RETENTION_MS);
      }
    } catch (error) {
      this.logger.error(`Scaling recommendation tick failed: ${describe(error)}`);
    } finally {
      this.running = false;
    }
  }

  private forgetRemoved(present: string[]): void {
    const kept = new Set(present);
    for (const clusterId of this.collector?.clusters() ?? []) {
      if (!kept.has(clusterId)) this.collector?.forget(clusterId);
    }
    for (const cache of [this.totals, this.unsupportedSaved]) {
      for (const clusterId of cache.keys()) {
        if (!kept.has(clusterId)) cache.delete(clusterId);
      }
    }
  }

  private async processCluster(connection: ConnectionStatus, now: number): Promise<void> {
    const clusterId = connection.id;
    try {
      const settings = await this.settingsOf(clusterId);
      const reason = await this.unsupportedReason(connection, settings);
      let evaluation: ScaleEvaluation;
      if (reason) {
        this.collector?.forget(clusterId);
        evaluation = notSupportedEvaluation(clusterId, now, reason);
      } else {
        await this.collect(clusterId, now);
        evaluation = await this.evaluate(clusterId, settings, now);
      }
      await this.saveEvaluation(evaluation);
      await this.withLock(clusterId, () => this.advance(clusterId, evaluation, settings, now));
    } catch (error) {
      this.logger.warn(`Scaling recommendation failed for ${clusterId}: ${describe(error)}`);
    }
  }

  private async saveEvaluation(evaluation: ScaleEvaluation, force = false): Promise<void> {
    const { clusterId, reason } = evaluation;
    if (!force && reason && this.unsupportedSaved.get(clusterId) === reason) return;
    await this.storage.saveScaleEvaluation(evaluation);
    if (reason) this.unsupportedSaved.set(clusterId, reason);
    else this.unsupportedSaved.delete(clusterId);
  }

  private async unsupportedReason(
    connection: Pick<ConnectionStatus, 'id' | 'host' | 'isConnected' | 'capabilities'>,
    settings: ScaleRecommendationSettings,
  ): Promise<ScaleNotSupportedReason | null> {
    if (!settings.enabled) return 'disabled';
    if (!connection.isConnected) return 'not_connected';
    if (connection.capabilities?.clusterEnabled !== true) return 'not_cluster';
    if (isElastiCacheServerlessHost(connection.host)) return 'serverless';
    if (!this.collector || !dialsDataNodes(this.registry.getConfig(connection.id))) {
      return 'not_dialed';
    }
    const clusterWide = await this.clusterMetrics?.usesClusterWideSlotStats(connection.id);
    if (clusterWide === false) return 'not_cluster_wide';
    return null;
  }

  private async collect(clusterId: string, now: number): Promise<void> {
    if (!this.collector) return;
    const sample = this.freshShardLoad(clusterId, now);
    const slotCpu = new Map(sample?.shards.map((shard) => [shard.nodeId, shard.cpuUsecPerSecond]));
    const result = await this.collector.collect(
      clusterId,
      now,
      (nodeId) => slotCpu.get(nodeId) ?? null,
    );
    if (result.missing.length > 0) {
      this.logger.debug(
        `Scaling recommendation: ${result.missing.join(', ')} of ${clusterId} did not answer INFO; this minute is not counted`,
      );
    }
    await this.storage.saveClusterNodeLoadSamples(result.samples);
  }

  private freshShardLoad(clusterId: string, now: number): ShardLoadSample | null {
    const sample = this.shardLoad?.getLatest(clusterId) ?? null;
    if (!sample || sample.settling || now - sample.timestamp > SHARD_LOAD_FRESH_MS) return null;
    return sample;
  }

  private async evaluate(
    clusterId: string,
    settings: ScaleRecommendationSettings,
    now: number,
  ): Promise<ScaleEvaluation> {
    const samples = await this.storage.getClusterNodeLoadSamples({
      clusterId,
      from: now - settings.windowMinutes * 60_000,
      to: now,
    });
    const totals = settings.forecastDays === null ? [] : await this.totalsOf(clusterId, now);
    const slotStats = await this.slotStatsOf(clusterId, now);
    const input = { clusterId, now, settings, samples, totals, slotStats, slotMoves: NO_SLOT_MOVES };
    const first = evaluateScale(input);
    // Only a rule that fired on one busy primary asks placement whether slot moves help.
    if (!first.cpu.viaMaxOnly || first.keyLevel) return first;
    return evaluateScale({ ...input, slotMoves: await this.slotMovesOf(clusterId, now) });
  }

  private async totalsOf(clusterId: string, now: number): Promise<ClusterLoadTotal[]> {
    const cached = this.totals.get(clusterId);
    if (cached && now - cached.at < TOTALS_REFRESH_MS) return cached.totals;
    const totals = await this.storage.getClusterLoadTotals({
      clusterId,
      from: now - SCALE_FORECAST_FIT_MS,
      to: now,
    });
    this.totals.set(clusterId, { at: now, totals });
    return totals;
  }

  private async rebalancePolicyOf(clusterId: string): Promise<RebalancePolicy> {
    if (!this.placement) return DEFAULT_REBALANCE_POLICY;
    return this.placement.rebalancePolicyFor(clusterId).catch(() => DEFAULT_REBALANCE_POLICY);
  }

  private async slotStatsOf(clusterId: string, now: number): Promise<ScaleSlotStatsFacts> {
    const sample = this.freshShardLoad(clusterId, now);
    if (!sample || !this.shardLoad) {
      let supported = false;
      try {
        supported = this.registry.get(clusterId).getCapabilities().hasClusterSlotStats === true;
      } catch {
        supported = false;
      }
      return { state: supported ? 'off' : 'unsupported', pinned: new Map() };
    }
    const { pinnedSlotShare } = await this.rebalancePolicyOf(clusterId);
    const pinned = new Map<string, ScalePinnedSlots>();
    for (const shard of sample.shards) {
      const slots = this.shardLoad.getSlots(clusterId, shard.nodeId);
      const total = slots.reduce((sum, slot) => sum + slot.cpuUsecPerSecond, 0);
      if (total <= 0) continue;
      const heavy = slots.filter((slot) => slot.cpuUsecPerSecond >= pinnedSlotShare * total);
      if (heavy.length === 0) continue;
      pinned.set(shard.nodeId, {
        share: heavy.reduce((sum, slot) => sum + slot.cpuUsecPerSecond, 0) / total,
        slots: heavy.map((slot) => slot.slot),
      });
    }
    return { state: 'on', pinned };
  }

  private async slotMovesOf(clusterId: string, now: number): Promise<ScaleSlotMoveFacts> {
    const sample = this.freshShardLoad(clusterId, now);
    const shardLoad = this.shardLoad;
    if (!this.placement || !shardLoad || !sample) return NO_SLOT_MOVES;
    const support = await this.placement.supportOf(clusterId).catch(() => null);
    if (
      !support?.modes.recommend.available ||
      support.issues.some((issue) => SLOT_MOVE_BLOCKERS.includes(issue.reason))
    ) {
      return NO_SLOT_MOVES;
    }
    const policy = await this.rebalancePolicyOf(clusterId);
    const shards: RebalanceShard[] = sample.shards.map((shard) => ({
      shardId: shard.nodeId,
      nodeAddr: shard.address,
      cpuUsecPerSecond: shard.cpuUsecPerSecond,
      slotCount: shard.slotCount,
      state: 'healthy',
      hot: false,
    }));
    return {
      supported: true,
      planFor: (nodeId) => {
        const slots = shardLoad.getSlots(clusterId, nodeId);
        if (slots.length === 0) return false;
        const verdict = planRebalance(
          {
            hotShardId: nodeId,
            shards: shards.map((shard) => (shard.shardId === nodeId ? { ...shard, hot: true } : shard)),
            slots,
          },
          policy,
        );
        return verdict.kind === 'plan';
      },
    };
  }

  // One cluster's records change only under its lock, so a snooze or a settings change
  // made from the API is not overwritten by a tick that read the record before it.
  private withLock<T>(clusterId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(clusterId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(run);
    const settled = next.catch(() => undefined);
    this.locks.set(clusterId, settled);
    void settled.then(() => {
      if (this.locks.get(clusterId) === settled) this.locks.delete(clusterId);
    });
    return next;
  }

  private async openOf(clusterId: string): Promise<ScaleRecommendation | null> {
    const [open] = await this.storage.listScaleRecommendations({
      clusterId,
      statuses: ['open'],
      limit: 1,
    });
    return open ?? null;
  }

  private async pendingOf(clusterId: string): Promise<ScaleRecommendation | null> {
    const actedOn = await this.storage.listScaleRecommendations({
      clusterId,
      statuses: ['acted_on'],
      limit: 5,
    });
    return actedOn.find((record) => record.actedOn?.verdict === 'pending') ?? null;
  }

  private async advance(
    clusterId: string,
    evaluation: ScaleEvaluation,
    settings: ScaleRecommendationSettings,
    now: number,
  ): Promise<void> {
    let pending = await this.pendingOf(clusterId);
    if (pending) pending = await this.follow(clusterId, pending, evaluation, settings, now);
    const open = await this.openOf(clusterId);
    if (open && !settings.enabled) {
      const { updated, events } = clearScaleRecommendation(open, now);
      await this.storage.updateScaleRecommendation(updated);
      await this.notify(clusterId, events, 'disabled');
      return;
    }
    const step = advanceScaleRecommendation({
      now,
      evaluation,
      open,
      hold: pending !== null,
      newId: randomUUID,
    });
    if (step.created) {
      const created = await this.storage.createScaleRecommendation(step.created);
      // Another monitor on the same storage opened it first; it sends the webhook.
      if (!created) return;
    }
    if (step.updated) await this.storage.updateScaleRecommendation(step.updated);
    await this.notify(clusterId, step.events);
  }

  private async follow(
    clusterId: string,
    pending: ScaleRecommendation,
    evaluation: ScaleEvaluation,
    settings: ScaleRecommendationSettings,
    now: number,
  ): Promise<ScaleRecommendation | null> {
    const step = followActedOn(pending, evaluation, settings.windowMinutes, now);
    let record = step.record;
    if (step.due) {
      const samples = await this.storage.getClusterNodeLoadSamples({
        clusterId,
        from: step.due.from,
        to: step.due.to,
      });
      const after = evaluateScale({
        clusterId,
        now: step.due.to,
        settings: { ...settings, windowMinutes: Math.round((step.due.to - step.due.from) / 60_000) },
        samples,
        totals: [],
        slotStats: { state: 'unsupported', pinned: new Map() },
        slotMoves: NO_SLOT_MOVES,
      });
      record = judgeActedOn(record, after, step.due, now);
    }
    if (step.changed || record !== step.record) await this.storage.updateScaleRecommendation(record);
    return record.actedOn?.verdict === 'pending' ? record : null;
  }

  private async notify(
    clusterId: string,
    events: ScaleLifetimeEvent[],
    clearedReason: ScaleRecommendationClearedReason = 'cleared',
  ): Promise<void> {
    if (events.length === 0 || !this.webhooks || !this.licensed()) return;
    const config = this.registry.getConfig(clusterId);
    if (!config) return;
    const clusterName = config.name ?? `${config.host}:${config.port}`;
    for (const event of events) {
      const record = event.record;
      const base: ScaleRecommendationWebhookData = {
        clusterId,
        clusterName,
        direction: record.direction,
        currentShards: record.actedOn?.shardsBefore ?? record.currentShards,
        targetShards: record.targetShards,
        uncappedTarget: record.uncappedTarget,
        rules: record.rules,
        cpu: { avg: record.evidence.cpu.avg, max: record.evidence.cpu.max },
        memory: { avg: record.evidence.memory.avg, max: record.evidence.memory.max },
        link: this.linkOf(clusterId),
        message: '',
        timestamp: Date.now(),
        instance: { host: config.host, port: config.port },
        connectionId: clusterId,
        alsoScopedTo: this.otherConnectionsOf(clusterId),
      };
      try {
        if (event.kind === 'opened' || event.kind === 'target_raised') {
          await this.webhooks.dispatchScaleRecommended({
            ...base,
            message: scaleRecommendedMessage(clusterName, record),
          });
        } else {
          const reason = event.kind === 'acted_on' ? 'acted_on' : clearedReason;
          await this.webhooks.dispatchScaleRecommendationCleared({
            ...base,
            reason,
            shardsAfter: record.actedOn?.shardsAfter ?? null,
            message: scaleClearedMessage(clusterName, record, reason),
          });
        }
      } catch (error) {
        this.logger.warn(`Scaling recommendation webhook failed for ${clusterId}: ${describe(error)}`);
      }
    }
  }

  private linkOf(clusterId: string): string {
    const path = scaleRecommendationPath(clusterId);
    const base = this.config?.get<string>('FRONTEND_URL');
    return base ? `${base.replace(/\/$/, '')}${path}` : path;
  }

  private otherConnectionsOf(clusterId: string): string[] {
    const ids = new Set<string>([
      ...this.registry
        .listMembers(clusterId)
        .filter((member) => member.membership?.retiredAt === undefined)
        .map((member) => member.id),
      ...(this.clusterIdentity?.otherClusterConnections(clusterId) ?? []).map(
        (each) => each.connectionId,
      ),
    ]);
    ids.delete(clusterId);
    return [...ids];
  }

  async settingsOf(clusterId: string): Promise<ScaleRecommendationSettings> {
    const stored = await this.storage.getScaleRecommendationSettings(clusterId);
    return stored?.settings ?? DEFAULT_SCALE_RECOMMENDATION_SETTINGS;
  }

  async getSettings(connectionId: string): Promise<ScaleRecommendationSettings> {
    return this.settingsOf(this.clusterIdOf(connectionId));
  }

  async updateSettings(connectionId: string, input: unknown): Promise<ScaleRecommendationSettings> {
    const parsed = parseScaleRecommendationSettings(input);
    if ('errors' in parsed) throw new ScaleSettingsError(parsed.errors);
    const clusterId = this.clusterIdOf(connectionId);
    const now = Date.now();
    await this.storage.saveScaleRecommendationSettings({
      clusterId,
      settings: parsed.settings,
      updatedAt: now,
    });
    // The evaluation reads the stored series again with the new settings; no history is lost.
    await this.reevaluate(clusterId, parsed.settings, now);
    return parsed.settings;
  }

  private async reevaluate(
    clusterId: string,
    settings: ScaleRecommendationSettings,
    now: number,
  ): Promise<void> {
    const connection = this.registry.list().find((each) => each.id === clusterId);
    if (!connection) return;
    try {
      const reason = await this.unsupportedReason(connection, settings);
      const evaluation = reason
        ? notSupportedEvaluation(clusterId, now, reason)
        : await this.evaluate(clusterId, settings, now);
      await this.saveEvaluation(evaluation, true);
      await this.withLock(clusterId, () => this.advance(clusterId, evaluation, settings, now));
    } catch (error) {
      this.logger.warn(`Scaling recommendation could not be evaluated for ${clusterId}: ${describe(error)}`);
    }
  }

  async snooze(
    connectionId: string,
    days: ScaleSnoozeDays,
    note: string | null,
    by: { userId: string; email: string | null } | null,
  ): Promise<ScaleRecommendation> {
    const clusterId = this.clusterIdOf(connectionId);
    return this.withLock(clusterId, async () => {
      const open = await this.openOf(clusterId);
      if (!open) throw new ScaleRecommendationNotOpen();
      const snoozed = snoozeScaleRecommendation(open, days, note, by, Date.now());
      await this.storage.updateScaleRecommendation(snoozed);
      return snoozed;
    });
  }

  async unsnooze(connectionId: string): Promise<ScaleRecommendation> {
    const clusterId = this.clusterIdOf(connectionId);
    return this.withLock(clusterId, async () => {
      const open = await this.openOf(clusterId);
      if (!open) throw new ScaleRecommendationNotOpen();
      const record = { ...open, snooze: null, updatedAt: Date.now() };
      await this.storage.updateScaleRecommendation(record);
      return record;
    });
  }

  async communityView(connectionId: string): Promise<ScaleRecommendationCommunityView> {
    const clusterId = this.clusterIdOf(connectionId);
    const evaluation = await this.storage.getScaleEvaluation(clusterId);
    return {
      tier: 'community',
      clusterId,
      connectionId,
      state: evaluation?.state ?? null,
      reason: evaluation?.reason ?? null,
      readyInMs: evaluation?.readyInMs ?? null,
      direction: evaluation?.state === 'recommended' ? 'out' : null,
    };
  }

  async view(connectionId: string, now: number = Date.now()): Promise<ScaleRecommendationView> {
    const clusterId = this.clusterIdOf(connectionId);
    const [evaluation, settings, open, pending] = await Promise.all([
      this.storage.getScaleEvaluation(clusterId),
      this.settingsOf(clusterId),
      this.openOf(clusterId),
      this.pendingOf(clusterId),
    ]);
    const samples = await this.storage.getClusterNodeLoadSamples({
      clusterId,
      from: now - settings.windowMinutes * 60_000,
      to: now,
    });
    return {
      tier: 'pro',
      clusterId,
      connectionId,
      evaluation,
      recommendation: open,
      pendingOutcome: pending,
      series: scaleSeriesOf(samples, now, settings.windowMinutes),
      settings,
    };
  }

  async history(connectionId: string): Promise<ScaleRecommendation[]> {
    return this.storage.listScaleRecommendations({
      clusterId: this.clusterIdOf(connectionId),
      limit: HISTORY_LIMIT,
    });
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
