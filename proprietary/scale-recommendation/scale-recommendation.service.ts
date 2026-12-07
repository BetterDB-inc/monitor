import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import {
  DEFAULT_SCALE_RECOMMENDATION_SETTINGS,
  Feature,
  SCALE_FORECAST_FIT_MS,
  SCALE_MEMORY_SAMPLE_RETENTION_MS,
  SCALE_SAMPLE_RETENTION_MS,
  WEBHOOK_EVENTS_PRO_SERVICE,
  isElastiCacheServerlessHost,
  parseScaleRecommendationSettings,
  scaleRecommendationPath,
  type ClusterLoadTotal,
  type ClusterNodeLoadSample,
  type ConnectionStatus,
  type IWebhookEventsProService,
  type PlacementSupport,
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
import type { ShardLoadSample, SlotLoadRate } from '@app/cluster/shard-load';
import { withTimeout } from '@app/common/utils/with-timeout';
import { LicenseService } from '@proprietary/licenses';
import { PlacementService } from '../placement/placement.service';
import {
  DEFAULT_REBALANCE_POLICY,
  planRebalance,
  type RebalancePolicy,
  type RebalanceShard,
} from '../anomaly-detection/rebalance-planner';
import { ScaleCollector } from './scale-collector';
import {
  DialingNodeReader,
  SCALE_INFO_TIMEOUT_MS,
  type ScaleNodeReader,
} from './scale-node-reader';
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
  holdScaleRecommendation,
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
// A minute holds while per-slot or placement facts cannot be read, for at most this
// long; after it the per-slot stats count as off.
export const SCALE_HOLD_MAX_MS = 10 * 60_000;
// The rows the adapters return from a series read by default.
const SAMPLE_READ_FLOOR = 200_000;
// A snooze, an unsnooze or a settings change that loses a write to another monitor reads
// the record again this many times before it gives up.
const WRITE_ATTEMPTS = 3;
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

export class ScaleRecommendationConflict extends Error {
  constructor() {
    super('The scaling recommendation changed while this request ran. Try again.');
  }
}

interface ShardLoadObservation {
  // A fresh, settled sample, or null.
  sample: ShardLoadSample | null;
  // Each primary's slot rates, read at the same moment as the sample.
  slots: ReadonlyMap<string, SlotLoadRate[]>;
  // Per-slot stats are on, but this tick has no usable sample.
  missing: boolean;
}

interface ClusterSupport {
  reason: ScaleNotSupportedReason | null;
  // False when a check did not answer in time: this minute is not measured, and that is
  // not a reason the cluster is unsupported.
  measurable: boolean;
}

type WebhookPort = Pick<
  IWebhookEventsProService,
  'dispatchScaleRecommended' | 'dispatchScaleRecommendationCleared'
>;

@Injectable()
export class ScaleRecommendationService implements OnModuleInit, OnModuleDestroy {
  // Every call the tick makes to a cluster, or to a service that reads one, is bounded so
  // one cluster that hangs cannot stall the others.
  static CALL_TIMEOUT_MS = SCALE_INFO_TIMEOUT_MS;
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
  // When the current run of held minutes of a cluster started.
  private readonly holdingSince = new Map<string, number>();
  // The latest minute an evaluation decided a hold for, per cluster. An evaluation that
  // started earlier and finishes later (a settings change) must not move the hold.
  private readonly holdDecidedAt = new Map<string, number>();
  // The slot-owning primaries of each cluster at its last collection.
  private readonly knownPrimaries = new Map<string, number>();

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
        await this.storage.pruneOldClusterNodeLoadSamples(now - this.sampleRetentionMs());
      }
    } catch (error) {
      this.logger.error(`Scaling recommendation tick failed: ${describe(error)}`);
    } finally {
      this.running = false;
    }
  }

  // In-memory storage keeps the samples in the heap, so it keeps 7 days, which still
  // covers the memory forecast; durable storage keeps 35.
  sampleRetentionMs(): number {
    const storageType = String(this.config?.get('STORAGE_TYPE') ?? 'memory').toLowerCase();
    return storageType === 'memory' ? SCALE_MEMORY_SAMPLE_RETENTION_MS : SCALE_SAMPLE_RETENTION_MS;
  }

  private bounded<T>(call: Promise<T>, what: string): Promise<T> {
    return withTimeout(call, ScaleRecommendationService.CALL_TIMEOUT_MS, `${what} timed out`);
  }

  private forgetRemoved(present: string[]): void {
    const kept = new Set(present);
    for (const clusterId of this.collector?.clusters() ?? []) {
      if (!kept.has(clusterId)) this.collector?.forget(clusterId);
    }
    for (const cache of [
      this.totals,
      this.unsupportedSaved,
      this.holdingSince,
      this.holdDecidedAt,
      this.knownPrimaries,
    ]) {
      for (const clusterId of cache.keys()) {
        if (!kept.has(clusterId)) cache.delete(clusterId);
      }
    }
  }

  private async processCluster(connection: ConnectionStatus, now: number): Promise<void> {
    const clusterId = connection.id;
    try {
      const settings = await this.settingsOf(clusterId);
      const support = await this.supportOf(connection, settings);
      let evaluation: ScaleEvaluation;
      let held = false;
      if (support.reason) {
        this.collector?.forget(clusterId);
        this.holdingSince.delete(clusterId);
        evaluation = notSupportedEvaluation(clusterId, now, support.reason);
      } else {
        const observation = this.observeShardLoad(clusterId, now);
        if (support.measurable) await this.collect(clusterId, now, observation);
        ({ evaluation, held } = await this.evaluate(clusterId, settings, now, observation));
      }
      // A held tick keeps the stored evaluation. It still follows the shard count.
      if (held) {
        this.logger.debug(
          `Scaling recommendation of ${clusterId} holds this minute: per-slot or placement facts could not be read`,
        );
        const shardCount = evaluation;
        await this.withLock(clusterId, () =>
          this.advanceHeld(clusterId, shardCount, settings, now),
        );
        return;
      }
      await this.saveEvaluation(evaluation);
      const written = await this.withLock(clusterId, () =>
        this.advance(clusterId, evaluation, settings, now),
      );
      if (!written) {
        this.logger.debug(
          `Scaling recommendation of ${clusterId} was changed by another writer; the next tick picks it up`,
        );
      }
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

  private async supportOf(
    connection: Pick<ConnectionStatus, 'id' | 'host' | 'isConnected' | 'capabilities'>,
    settings: ScaleRecommendationSettings,
  ): Promise<ClusterSupport> {
    const unsupported = (reason: ScaleNotSupportedReason) => ({ reason, measurable: false });
    if (!settings.enabled) return unsupported('disabled');
    if (!connection.isConnected) return unsupported('not_connected');
    if (connection.capabilities?.clusterEnabled !== true) return unsupported('not_cluster');
    if (isElastiCacheServerlessHost(connection.host)) return unsupported('serverless');
    if (!this.collector || !dialsDataNodes(this.registry.getConfig(connection.id))) {
      return unsupported('not_dialed');
    }
    if (!this.clusterMetrics) return { reason: null, measurable: true };
    let clusterWide: boolean | null;
    try {
      clusterWide = await this.bounded(
        this.clusterMetrics.usesClusterWideSlotStats(connection.id),
        'the cluster-wide check',
      );
    } catch {
      return { reason: null, measurable: false };
    }
    if (clusterWide === false) return unsupported('not_cluster_wide');
    return { reason: null, measurable: clusterWide !== null };
  }

  private async collect(
    clusterId: string,
    now: number,
    observation: ShardLoadObservation,
  ): Promise<void> {
    if (!this.collector) return;
    const slotCpu = new Map(
      observation.sample?.shards.map((shard) => [shard.nodeId, shard.cpuUsecPerSecond]),
    );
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
    if (result.primaryCount !== null) this.knownPrimaries.set(clusterId, result.primaryCount);
    await this.storage.saveClusterNodeLoadSamples(result.samples);
  }

  // One read of the shard load for the whole tick, slots included, so the hot key check
  // and the rebalance-first check never mix two observations.
  private observeShardLoad(clusterId: string, now: number): ShardLoadObservation {
    const shardLoad = this.shardLoad;
    const latest = shardLoad?.getLatest(clusterId) ?? null;
    const fresh =
      latest && !latest.settling && now - latest.timestamp <= SHARD_LOAD_FRESH_MS ? latest : null;
    if (fresh && shardLoad) {
      return {
        sample: fresh,
        slots: new Map(
          fresh.shards.map((shard) => [shard.nodeId, shardLoad.getSlots(clusterId, shard.nodeId)]),
        ),
        missing: false,
      };
    }
    // Per-slot stats that are on but have no usable sample this tick (settling after a
    // restart, a slot move or a failover, or a gap in the poll) are not the same as
    // per-slot stats that are off: the checks they feed cannot run, so the tick holds.
    // Before the first poll the shard load reports nothing; the server's support for
    // per-slot stats decides then.
    const usage = shardLoad?.reportsUsage(clusterId) ?? null;
    const missing = usage === true || (usage === null && this.hasClusterSlotStats(clusterId));
    return { sample: null, slots: new Map(), missing };
  }

  private hasClusterSlotStats(clusterId: string): boolean {
    try {
      return this.registry.get(clusterId).getCapabilities().hasClusterSlotStats === true;
    } catch {
      return false;
    }
  }

  // Held when per-slot stats are on but could not be read, or a placement read did not
  // answer in time. A hold lasts at most SCALE_HOLD_MAX_MS; after it, and in the
  // evaluation a held tick returns for its shard count, per-slot stats count as off.
  private async evaluate(
    clusterId: string,
    settings: ScaleRecommendationSettings,
    now: number,
    observation: ShardLoadObservation,
  ): Promise<{ evaluation: ScaleEvaluation; held: boolean }> {
    const samples = await this.samplesIn(clusterId, now - settings.windowMinutes * 60_000, now);
    const totals = settings.forecastDays === null ? [] : await this.totalsOf(clusterId, now);
    const input = { clusterId, now, settings, samples, totals, slotMoves: NO_SLOT_MOVES };
    // False when a later evaluation already decided the hold of this cluster.
    const current = () => {
      const decided = this.holdDecidedAt.get(clusterId);
      if (decided !== undefined && now < decided) return false;
      this.holdDecidedAt.set(clusterId, now);
      return true;
    };
    const hold = () => {
      const evaluation = evaluateScale({
        ...input,
        slotStats: { state: 'off', pinned: new Map() },
      });
      if (!current()) return { evaluation, held: true };
      const since = this.holdingSince.get(clusterId) ?? now;
      this.holdingSince.set(clusterId, since);
      return { evaluation, held: now - since < SCALE_HOLD_MAX_MS };
    };
    const endHold = () => {
      if (current()) this.holdingSince.delete(clusterId);
    };
    if (observation.missing) return hold();
    let policy = DEFAULT_REBALANCE_POLICY;
    if (observation.sample && this.placement) {
      try {
        policy = await this.bounded(
          this.placement.rebalancePolicyFor(clusterId),
          'the placement policy',
        );
      } catch {
        return hold();
      }
    }
    const withSlotStats = { ...input, slotStats: this.slotStatsOf(clusterId, observation, policy) };
    const first = evaluateScale(withSlotStats);
    // Only a rule that fired on one busy primary asks placement whether slot moves help.
    if (first.cpu.viaMaxOnly && !first.keyLevel) {
      const slotMoves = await this.slotMovesOf(clusterId, observation, policy);
      if (!slotMoves) return hold();
      endHold();
      return { evaluation: evaluateScale({ ...withSlotStats, slotMoves }), held: false };
    }
    endHold();
    return { evaluation: first, held: false };
  }

  // Every row of a range. The adapters return only the newest 200,000 rows unless asked
  // for more, which a large cluster passes within a day: the limit follows the range and
  // the primary count, with room for a count that changed inside the range.
  private async samplesIn(
    clusterId: string,
    from: number,
    to: number,
  ): Promise<ClusterNodeLoadSample[]> {
    const primaries =
      this.knownPrimaries.get(clusterId) ??
      (await this.storage.getScaleEvaluation(clusterId))?.currentShards ??
      0;
    const minutes = Math.ceil((to - from) / 60_000) + 1;
    const limit = Math.max(SAMPLE_READ_FLOOR, minutes * Math.max(primaries, 1) * 2);
    return this.storage.getClusterNodeLoadSamples({ clusterId, from, to, limit });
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

  private slotStatsOf(
    clusterId: string,
    observation: ShardLoadObservation,
    policy: RebalancePolicy,
  ): ScaleSlotStatsFacts {
    const sample = observation.sample;
    if (!sample) {
      return {
        state: this.hasClusterSlotStats(clusterId) ? 'off' : 'unsupported',
        pinned: new Map(),
      };
    }
    const pinned = new Map<string, ScalePinnedSlots>();
    for (const shard of sample.shards) {
      const slots = observation.slots.get(shard.nodeId) ?? [];
      const total = slots.reduce((sum, slot) => sum + slot.cpuUsecPerSecond, 0);
      if (total <= 0) continue;
      const heavy = slots.filter((slot) => slot.cpuUsecPerSecond >= policy.pinnedSlotShare * total);
      if (heavy.length === 0) continue;
      pinned.set(shard.nodeId, {
        share: heavy.reduce((sum, slot) => sum + slot.cpuUsecPerSecond, 0) / total,
        slots: heavy.map((slot) => slot.slot),
      });
    }
    return { state: 'on', pinned };
  }

  // Null when the placement support check did not answer in time.
  private async slotMovesOf(
    clusterId: string,
    observation: ShardLoadObservation,
    policy: RebalancePolicy,
  ): Promise<ScaleSlotMoveFacts | null> {
    const sample = observation.sample;
    if (!this.placement || !sample) return NO_SLOT_MOVES;
    let support: PlacementSupport;
    try {
      support = await this.bounded(
        this.placement.supportOf(clusterId),
        'the placement support check',
      );
    } catch {
      return null;
    }
    if (
      !support.modes.recommend.available ||
      support.issues.some((issue) => SLOT_MOVE_BLOCKERS.includes(issue.reason))
    ) {
      return NO_SLOT_MOVES;
    }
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
        const slots = observation.slots.get(nodeId) ?? [];
        if (slots.length === 0) return false;
        const verdict = planRebalance(
          {
            hotShardId: nodeId,
            shards: shards.map((shard) =>
              shard.shardId === nodeId ? { ...shard, hot: true } : shard,
            ),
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

  // One step of the lifetime. Every write is conditional on the revision that was read;
  // webhooks go out only after it succeeded. False when another writer changed a record
  // first: nothing is sent, and the next tick does the work again.
  private async advance(
    clusterId: string,
    evaluation: ScaleEvaluation,
    settings: ScaleRecommendationSettings,
    now: number,
  ): Promise<boolean> {
    let pending = await this.pendingOf(clusterId);
    if (pending) {
      // The verdict needs this minute to be complete: an incomplete one may hide a new
      // primary. A settings re-evaluation is never at a collected minute, so it waits.
      const judge = evaluation.latestCompleteAt === now;
      const followed = await this.follow(clusterId, pending, evaluation, settings, now, judge);
      if (!followed.written) return false;
      pending = followed.pending;
    }
    const open = await this.openOf(clusterId);
    // Read the settings again under the lock: a disable that landed during this tick
    // wins over the settings the tick started with.
    const enabled = settings.enabled && (await this.settingsOf(clusterId)).enabled;
    if (open && !enabled) {
      const { updated, events } = clearScaleRecommendation(open, now);
      if (!(await this.storage.updateScaleRecommendation(updated))) return false;
      await this.notify(clusterId, events, 'disabled');
      return true;
    }
    const step = advanceScaleRecommendation({
      now,
      evaluation,
      open,
      hold: pending !== null,
      newId: randomUUID,
    });
    if (step.created) {
      if (!enabled || !(await this.settingsOf(clusterId)).enabled) return true;
      const created = await this.storage.createScaleRecommendation(step.created);
      // Another monitor on the same storage opened it first; it sends the webhook.
      if (!created) return true;
    }
    if (step.updated && !(await this.storage.updateScaleRecommendation(step.updated))) {
      return false;
    }
    await this.notify(clusterId, step.events);
    return true;
  }

  // A held minute: follow a recommendation being judged, and mark an open one acted on
  // when the shard count grew. Nothing opens, rises or clears.
  private async advanceHeld(
    clusterId: string,
    evaluation: ScaleEvaluation,
    settings: ScaleRecommendationSettings,
    now: number,
  ): Promise<boolean> {
    const pending = await this.pendingOf(clusterId);
    if (pending) {
      // A minute with a primary missing may hide a new primary, so the topology it shows
      // may be old: the verdict waits for a complete minute.
      const judge = evaluation.latestCompleteAt === now;
      const followed = await this.follow(clusterId, pending, evaluation, settings, now, judge);
      if (!followed.written) return false;
    }
    const open = await this.openOf(clusterId);
    if (!open) return true;
    const step = holdScaleRecommendation(open, evaluation, now);
    if (step.updated && !(await this.storage.updateScaleRecommendation(step.updated))) {
      return false;
    }
    await this.notify(clusterId, step.events);
    return true;
  }

  private async follow(
    clusterId: string,
    pending: ScaleRecommendation,
    evaluation: ScaleEvaluation,
    settings: ScaleRecommendationSettings,
    now: number,
    judge = true,
  ): Promise<{ pending: ScaleRecommendation | null; written: boolean }> {
    const step = followActedOn(pending, evaluation, settings.windowMinutes, now);
    let record = step.record;
    if (step.due && judge) {
      const samples = await this.samplesIn(clusterId, step.due.from, step.due.to);
      const totals = record.rules.includes('memory_forecast')
        ? await this.storage.getClusterLoadTotals({
            clusterId,
            from: step.due.to - SCALE_FORECAST_FIT_MS,
            to: step.due.to,
          })
        : [];
      const after = evaluateScale({
        clusterId,
        now: step.due.to,
        settings: {
          ...settings,
          windowMinutes: Math.round((step.due.to - step.due.from) / 60_000),
          forecastDays: settings.forecastDays ?? DEFAULT_SCALE_RECOMMENDATION_SETTINGS.forecastDays,
        },
        samples,
        totals,
        slotStats: { state: 'unsupported', pinned: new Map() },
        slotMoves: NO_SLOT_MOVES,
      });
      record = judgeActedOn(record, after, step.due, now);
    }
    if (step.changed || record !== step.record) {
      if (!(await this.storage.updateScaleRecommendation(record))) {
        return { pending: null, written: false };
      }
    }
    return { pending: record.actedOn?.verdict === 'pending' ? record : null, written: true };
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
        this.logger.warn(
          `Scaling recommendation webhook failed for ${clusterId}: ${describe(error)}`,
        );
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
    let evaluation: ScaleEvaluation;
    try {
      const support = await this.supportOf(connection, settings);
      if (support.reason) {
        evaluation = notSupportedEvaluation(clusterId, now, support.reason);
      } else {
        const result = await this.evaluate(
          clusterId,
          settings,
          now,
          this.observeShardLoad(clusterId, now),
        );
        // A held minute is left to the next tick.
        if (result.held) return;
        evaluation = result.evaluation;
      }
      await this.saveEvaluation(evaluation, true);
    } catch (error) {
      this.logger.warn(
        `Scaling recommendation could not be evaluated for ${clusterId}: ${describe(error)}`,
      );
      return;
    }
    const evaluated = evaluation;
    // The settings are saved by now, so a record write lost to another monitor does not
    // fail the request: the next tick brings the record in line.
    try {
      await this.retried(clusterId, () => this.advance(clusterId, evaluated, settings, now));
    } catch (error) {
      if (!(error instanceof ScaleRecommendationConflict)) throw error;
      this.logger.debug(
        `Scaling recommendation of ${clusterId} changed during a settings update; the next tick picks it up`,
      );
    }
  }

  // Runs a read-change-write under the cluster's lock, reading again when another
  // monitor wrote the record in between, and gives up after a few attempts.
  private async retried<T>(clusterId: string, attempt: () => Promise<T | false>): Promise<T> {
    for (let tries = 0; tries < WRITE_ATTEMPTS; tries++) {
      const result = await this.withLock(clusterId, attempt);
      if (result !== false) return result;
    }
    throw new ScaleRecommendationConflict();
  }

  async snooze(
    connectionId: string,
    days: ScaleSnoozeDays,
    note: string | null,
    by: { userId: string; email: string | null } | null,
  ): Promise<ScaleRecommendation> {
    const clusterId = this.clusterIdOf(connectionId);
    return this.retried(clusterId, async () => {
      const open = await this.openOf(clusterId);
      if (!open) throw new ScaleRecommendationNotOpen();
      const snoozed = snoozeScaleRecommendation(open, days, note, by, Date.now());
      if (!(await this.storage.updateScaleRecommendation(snoozed))) return false;
      return { ...snoozed, revision: snoozed.revision + 1 };
    });
  }

  async unsnooze(connectionId: string): Promise<ScaleRecommendation> {
    const clusterId = this.clusterIdOf(connectionId);
    return this.retried(clusterId, async () => {
      const open = await this.openOf(clusterId);
      if (!open) throw new ScaleRecommendationNotOpen();
      const record = { ...open, snooze: null, updatedAt: Math.max(open.updatedAt, Date.now()) };
      if (!(await this.storage.updateScaleRecommendation(record))) return false;
      return { ...record, revision: record.revision + 1 };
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
    const samples = await this.samplesIn(clusterId, now - settings.windowMinutes * 60_000, now);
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
