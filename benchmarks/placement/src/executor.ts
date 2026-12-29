import type {
  PlacementAction,
  PlacementGatePurpose,
  PlacementGateResult,
  PlacementSettings,
  PlacementStep,
} from '@betterdb/shared';
import { rebalancePolicyOf, rebalanceShards } from './glue';
import { type LoadModel, TOTAL_SLOTS, slotCpu, slotKeys, slotWrites } from './model';
import {
  type ConfirmedMove,
  type ExportBufferLimit,
  type MemoryAdapter,
  type NodeSlotStats,
  type PlacementExportFacts,
  type PlacementFactsPort,
  type PlacementNodeRead,
  type PlacementRunner,
  type RebalancePlan,
  type RebalanceVerdict,
  type RunReport,
  type SlotMoveCall,
  type SlotMoveNode,
  type SlotMovePort,
  type SlotMovePrepared,
  type RebalanceRunResult,
  PLACEMENT_EPOCH_WINDOW_MS,
  PLACEMENT_EXPORT_OVERRUN_HOLD_MS,
  PlacementEpochs,
  exportRateOf,
  jobNamesOf,
  placementGate,
  planRebalances,
  quarantinedShardIds,
  readPlacementGateFacts,
  sameMoves,
  staleClientsOf,
} from './product';
import type { Simulation } from './simulate';

export const BYTES_PER_KEY = 8 * 1024;
export const BYTES_PER_SECOND = 1024 ** 2;
export const EXPORT_LOST =
  'Connection lost to target. Check CLUSTER GETSLOTMIGRATIONS on the target node for more information.';
/** How long a slot export job replicates after its snapshot, so that a 5 s follow sees the phase. */
const REPLICATING_MS = 10_000;

export interface ExportModel {
  limit: ExportBufferLimit;
  /** Bytes of slot data the source's fork snapshots per second. */
  snapshotBytesPerSecond: number;
}
/** CPU time one request takes, to turn the CPU of a slot into its request rate. */
export const USEC_PER_REQUEST = 50;

export interface EmulatedJob {
  jobName: string;
  sourceNodeId: string;
  targetNodeId: string;
  ranges: Array<[number, number]>;
  bytes: number;
  startedAt: number;
  finishAt: number;
  state: 'running' | 'finished' | 'cancelled' | 'failed';
  foreign: boolean;
  snapshotEndsAt?: number;
}

export interface Clock {
  now: number;
}

interface EmulatedNode {
  id: string;
  address: string;
  configEpoch: number;
}

const rangeText = (ranges: ReadonlyArray<readonly [number, number]>) =>
  ranges.map(([start, end]) => (start === end ? `${start}` : `${start}-${end}`)).join(' ');

export class EmulatedCluster {
  readonly jobs: EmulatedJob[] = [];
  readonly pingMs = new Map<string, number>();
  private readonly addedCpu = new Map<string, number>();
  private readonly cpuStaysOn = new Map<number, string>();
  private cpuOverheadUsec = 0;
  private readonly owner: string[];
  private readonly nodes: EmulatedNode[];
  private readonly slotRate: number[];
  private readonly cpuSec = new Map<string, number>();
  private cpuAt: number | null = null;
  private readonly staleSlots = new Map<
    number,
    { nodeId: string; share: number; refreshMs: number | null }
  >();
  private readonly movedAt = new Map<number, number>();
  private readonly movedCount = new Map<string, number>();
  private readonly commandCount = new Map<string, number>();
  private countersAt: number | null = null;
  private count = 0;
  private export: ExportModel | null = null;
  private advancedAt = 0;
  private readonly streamReadAt = new Map<string, number>();
  private readsOnly = false;
  readonly disconnections = new Map<string, number>();

  constructor(
    private readonly model: LoadModel,
    readonly clock: Clock,
  ) {
    this.nodes = model.shards.map((shard) => ({
      id: shard.nodeId,
      address: shard.address,
      configEpoch: 1,
    }));
    this.owner = Array.from<string>({ length: TOTAL_SLOTS });
    for (const shard of model.shards) {
      for (let slot = shard.slots[0]; slot <= shard.slots[1]; slot++)
        this.owner[slot] = shard.nodeId;
    }
    this.slotRate = Array.from({ length: TOTAL_SLOTS }, (_, slot) => slotCpu(model, slot));
  }

  slotCpuOf(ranges: ReadonlyArray<readonly [number, number]>): number {
    let total = 0;
    for (const [start, end] of ranges) {
      for (let slot = start; slot <= end; slot++) total += this.slotRate[slot];
    }
    return total;
  }

  slotCpuByNode(): Record<string, number> {
    const rates: Record<string, number> = Object.fromEntries(
      this.nodes.map((node) => [node.id, 0]),
    );
    for (let slot = 0; slot < TOTAL_SLOTS; slot++) rates[this.owner[slot]] += this.slotRate[slot];
    return rates;
  }

  nodeCpuRates(): Record<string, number> {
    const rates: Record<string, number> = Object.fromEntries(
      this.nodes.map((node) => [node.id, this.cpuOverheadUsec + (this.addedCpu.get(node.id) ?? 0)]),
    );
    for (let slot = 0; slot < TOTAL_SLOTS; slot++) {
      rates[this.cpuStaysOn.get(slot) ?? this.owner[slot]] += this.slotRate[slot];
    }
    return rates;
  }

  get extraCpu(): ReadonlyMap<string, number> {
    return this.addedCpu;
  }

  setExtraCpu(nodeId: string, usecPerSecond: number): void {
    this.accrueCpu();
    this.addedCpu.set(nodeId, usecPerSecond);
  }

  /**
   * Turns on the slot export buffer: a job snapshots at the given rate while the source holds the
   * writes of its slots, and fails the way Valkey does once the buffer passes the hard limit.
   */
  enableExport(model: ExportModel): void {
    this.export = model;
  }

  setExportLimit(limit: ExportBufferLimit): void {
    if (this.export) this.export = { ...this.export, limit };
  }

  get exportLimit(): ExportBufferLimit | null {
    return this.export?.limit ?? null;
  }

  /** The slots keep their inbound bytes, but none of them is a write. */
  serveReadsOnly(): void {
    this.readsOnly = true;
  }

  /** The node's master_repl_offset rate: null until two reads at least 30 s apart. */
  replicationRateOf(nodeId: string): number | null {
    const first = this.streamReadAt.get(nodeId);
    if (first === undefined) this.streamReadAt.set(nodeId, this.clock.now);
    if (first === undefined || this.clock.now - first < 30_000) return null;
    if (this.readsOnly) return 0;
    let total = 0;
    for (let slot = 0; slot < TOTAL_SLOTS; slot++) {
      if (this.owner[slot] === nodeId) total += slotWrites(this.model, slot);
    }
    return total;
  }

  writesOf(ranges: ReadonlyArray<readonly [number, number]>): number {
    let total = 0;
    for (const [start, end] of ranges) {
      for (let slot = start; slot <= end; slot++) total += slotWrites(this.model, slot);
    }
    return total;
  }

  /** The buffer grows with the writes while the fork snapshots, then drains at what the link carries beyond them. */
  private bufferOf(job: EmulatedJob, at = this.clock.now): number {
    if (job.snapshotEndsAt === undefined || !this.export) return 0;
    const writes = this.writesOf(job.ranges);
    const peak = (writes * (Math.min(at, job.snapshotEndsAt) - job.startedAt)) / 1000;
    if (at <= job.snapshotEndsAt) return peak;
    const drain = this.export.snapshotBytesPerSecond - writes;
    return Math.max(0, peak - (drain * (at - job.snapshotEndsAt)) / 1000);
  }

  /** Highest buffer of a job between two advances: it peaks where the snapshot ends. */
  private peakSince(job: EmulatedJob, from: number, to: number): number {
    const points = [from, to];
    if (job.snapshotEndsAt !== undefined && job.snapshotEndsAt > from && job.snapshotEndsAt < to) {
      points.push(job.snapshotEndsAt);
    }
    return Math.max(...points.map((at) => this.bufferOf(job, at)));
  }

  /** mem_cluster_slot_export of a node: what its running exports hold. */
  exportBufferOf(nodeId: string): number {
    return this.jobs
      .filter((job) => job.state === 'running' && job.sourceNodeId === nodeId)
      .reduce((total, job) => total + this.bufferOf(job), 0);
  }

  keepCpuOn(slot: number, nodeId: string): void {
    this.accrueCpu();
    this.cpuStaysOn.set(slot, nodeId);
  }

  /**
   * Clients that keep sending `share` of the requests of a slot to the node that owned it,
   * after the slot moved: for good, or only for `refreshMs` when they refresh their slot map.
   */
  staleClients(slot: number, nodeId: string, share: number, refreshMs: number | null = null): void {
    this.accrueCounters();
    this.staleSlots.set(slot, { nodeId, share, refreshMs });
  }

  /** Cumulative `errorstat_MOVED` and `total_commands_processed` of every node, as `INFO` shows them. */
  nodeRedirectCounters(): { moved: Record<string, number>; commands: Record<string, number> } {
    this.accrueCounters();
    this.countersAt = this.clock.now;
    const read = (counts: Map<string, number>) =>
      Object.fromEntries(this.nodes.map((node) => [node.id, Math.floor(counts.get(node.id) ?? 0)]));
    return { moved: read(this.movedCount), commands: read(this.commandCount) };
  }

  private accrueCounters(): void {
    const now = this.clock.now;
    if (this.countersAt === null || now <= this.countersAt) return;
    const from = this.countersAt;
    const seconds = (now - from) / 1000;
    for (let slot = 0; slot < TOTAL_SLOTS; slot++) {
      const requests = this.slotRate[slot] / USEC_PER_REQUEST;
      const owner = this.owner[slot];
      this.commandCount.set(owner, (this.commandCount.get(owner) ?? 0) + requests * seconds);
      const stale = this.staleSlots.get(slot);
      const movedAt = this.movedAt.get(slot);
      if (!stale || movedAt === undefined || owner === stale.nodeId) continue;
      const redirectedFrom = Math.max(from, movedAt);
      const redirectedTo =
        stale.refreshMs === null ? now : Math.min(now, movedAt + stale.refreshMs);
      if (redirectedTo <= redirectedFrom) continue;
      this.movedCount.set(
        stale.nodeId,
        (this.movedCount.get(stale.nodeId) ?? 0) +
          (stale.share * requests * (redirectedTo - redirectedFrom)) / 1000,
      );
    }
    this.countersAt = now;
  }

  setCpuOverhead(usecPerSecond: number): void {
    this.accrueCpu();
    this.cpuOverheadUsec = usecPerSecond;
  }

  nodeCpuSec(): Record<string, number> {
    this.accrueCpu();
    this.cpuAt = this.clock.now;
    return Object.fromEntries(this.nodes.map((node) => [node.id, this.cpuSec.get(node.id) ?? 0]));
  }

  private accrueCpu(): void {
    const now = this.clock.now;
    if (this.cpuAt === null || now <= this.cpuAt) return;
    const rates = this.nodeCpuRates();
    const seconds = (now - this.cpuAt) / 1000;
    for (const node of this.nodes) {
      this.cpuSec.set(node.id, (this.cpuSec.get(node.id) ?? 0) + (rates[node.id] * seconds) / 1e6);
    }
    this.cpuAt = now;
  }

  bytesOf(ranges: ReadonlyArray<readonly [number, number]>): number {
    let keys = 0;
    for (const [start, end] of ranges) {
      for (let slot = start; slot <= end; slot++) keys += slotKeys(this.model, slot);
    }
    return keys * BYTES_PER_KEY;
  }

  slotStatsAt(seconds: number): NodeSlotStats[] {
    const byOwner = new Map<string, NodeSlotStats['stats']>(
      this.nodes.map((node) => [node.id, {}]),
    );
    const bytes = Math.round(this.model.baseBytesPerSlot * seconds);
    for (let slot = 0; slot < TOTAL_SLOTS; slot++) {
      const stats = byOwner.get(this.owner[slot]);
      if (!stats) continue;
      stats[slot] = {
        key_count: slotKeys(this.model, slot),
        cpu_usec: Math.round(this.slotRate[slot] * seconds),
        network_bytes_in: bytes,
        network_bytes_out: bytes,
      };
    }
    return this.nodes.map((node) => ({
      nodeId: node.id,
      address: node.address,
      stats: byOwner.get(node.id) ?? {},
    }));
  }

  owns(nodeId: string, ranges: ReadonlyArray<readonly [number, number]>): boolean {
    return ranges.every(([start, end]) => {
      for (let slot = start; slot <= end; slot++) if (this.owner[slot] !== nodeId) return false;
      return true;
    });
  }

  advance(): void {
    for (const job of this.jobs) {
      if (job.state !== 'running') continue;
      if (this.export && job.snapshotEndsAt !== undefined) {
        const { hardBytes } = this.export.limit;
        if (hardBytes > 0 && this.peakSince(job, this.advancedAt, this.clock.now) >= hardBytes) {
          job.state = 'failed';
          this.disconnections.set(
            job.sourceNodeId,
            (this.disconnections.get(job.sourceNodeId) ?? 0) + 1,
          );
          continue;
        }
        // The job ends once its buffer has drained.
        if (this.bufferOf(job) > 0) continue;
      }
      if (job.finishAt > this.clock.now) continue;
      this.accrueCpu();
      this.accrueCounters();
      for (const [start, end] of job.ranges) {
        for (let slot = start; slot <= end; slot++) {
          this.owner[slot] = job.targetNodeId;
          this.movedAt.set(slot, this.clock.now);
        }
      }
      job.state = 'finished';
      const target = this.nodes.find((node) => node.id === job.targetNodeId);
      if (target) target.configEpoch += 1;
    }
    this.advancedAt = this.clock.now;
  }

  migrateSlots(
    sourceNodeId: string,
    targetNodeId: string,
    ranges: Array<[number, number]>,
    foreign = false,
  ): { ok: true; job: EmulatedJob } | { ok: false; message: string } {
    if (!this.nodes.some((node) => node.id === targetNodeId)) {
      return { ok: false, message: `ERR Unknown node ${targetNodeId}` };
    }
    if (!this.owns(sourceNodeId, ranges)) {
      return { ok: false, message: 'ERR the node does not own every slot of the range' };
    }
    const moving = this.jobs.some(
      (job) =>
        job.state === 'running' &&
        job.ranges.some(([start, end]) => ranges.some(([from, to]) => start <= to && from <= end)),
    );
    if (moving) return { ok: false, message: 'ERR a slot of the range is already migrating' };
    const bytes = this.bytesOf(ranges);
    const snapshotMs = this.export
      ? Math.max(1_000, Math.ceil((bytes / this.export.snapshotBytesPerSecond) * 1000))
      : undefined;
    const job: EmulatedJob = {
      jobName: `${foreign ? 'ops' : 'job'}-${++this.count}`,
      sourceNodeId,
      targetNodeId,
      ranges: ranges.map(([start, end]) => [start, end]),
      bytes,
      startedAt: this.clock.now,
      finishAt:
        snapshotMs === undefined
          ? this.clock.now + Math.max(1_000, Math.ceil((bytes / BYTES_PER_SECOND) * 1000))
          : this.clock.now + snapshotMs + REPLICATING_MS,
      ...(snapshotMs === undefined ? {} : { snapshotEndsAt: this.clock.now + snapshotMs }),
      state: 'running',
      foreign,
    };
    this.jobs.push(job);
    return { ok: true, job };
  }

  cancelSlotMigrations(sourceNodeId: string): string[] {
    const cancelled = this.jobs.filter(
      (job) =>
        job.state === 'running' &&
        (job.sourceNodeId === sourceNodeId || job.targetNodeId === sourceNodeId),
    );
    for (const job of cancelled) job.state = 'cancelled';
    return cancelled.map((job) => job.jobName);
  }

  report(): RunReport {
    return {
      jobViews: this.jobs
        .filter((job) => job.state === 'running')
        .map((job) => ({
          jobName: job.jobName,
          sourceNodeId: job.sourceNodeId,
          targetNodeId: job.targetNodeId,
          slotRange: rangeText(job.ranges),
          phase:
            job.snapshotEndsAt !== undefined && this.clock.now >= job.snapshotEndsAt
              ? 'replicating'
              : 'snapshotting',
        })),
      finishedJobs: this.jobs.filter((job) => job.state === 'finished').map((job) => job.jobName),
      cancelledJobs: this.jobs.filter((job) => job.state === 'cancelled').map((job) => job.jobName),
      failed: this.jobs
        .filter((job) => job.state === 'failed')
        .map((job) => ({
          jobName: job.jobName,
          message: EXPORT_LOST,
          sourceNodeId: job.sourceNodeId,
          targetNodeId: job.targetNodeId,
          slotRange: rangeText(job.ranges),
        })),
    };
  }

  ping(nodeId: string): number | null {
    if (!this.nodes.some((node) => node.id === nodeId)) return null;
    return this.pingMs.get(nodeId) ?? 1;
  }

  migrating(): boolean {
    return this.jobs.some((job) => job.state === 'running');
  }

  runNodes(): SlotMoveNode[] {
    return this.nodes.map((node) => {
      const slots: number[][] = [];
      for (let slot = 0; slot < TOTAL_SLOTS; slot++) {
        if (this.owner[slot] !== node.id) continue;
        const last = slots.at(-1);
        if (last && last[1] === slot - 1) last[1] = slot;
        else slots.push([slot, slot]);
      }
      return { id: node.id, address: node.address, role: 'master', state: 'healthy', slots };
    });
  }

  nodeReads(): PlacementNodeRead[] {
    return this.nodes.map((node) => ({
      id: node.id,
      address: node.address,
      role: 'master',
      state: 'healthy',
      shardId: node.id,
      collected: true,
      configEpoch: node.configEpoch,
    }));
  }
}

export interface SentCommand {
  at: number;
  by: string;
  command: 'MIGRATESLOTS' | 'CANCELSLOTMIGRATIONS';
  sourceNodeId: string;
  targetNodeId?: string;
  bytes?: number;
  jobName?: string;
}

export class PlacementWorld {
  readonly epochs = new PlacementEpochs();
  readonly sent: SentCommand[] = [];
  readonly runners: PlacementRunner[] = [];
  store: MemoryAdapter | null = null;
  paused = false;

  constructor(
    readonly cluster: EmulatedCluster,
    readonly simulation: Simulation,
    readonly settings: PlacementSettings,
  ) {}

  get now(): number {
    return this.cluster.clock.now;
  }

  observeEpochs(): void {
    const moved = [
      ...new Set(
        this.runners.flatMap((runner) =>
          runner.movedShardsSince('seed', this.now - PLACEMENT_EPOCH_WINDOW_MS),
        ),
      ),
    ];
    this.epochs.observe('seed', this.cluster.nodeReads(), this.now, moved);
  }

  observeNodeCpu(): void {
    const read = this.cluster.nodeCpuSec();
    for (const runner of this.runners) runner.observeNodeCpu('seed', this.now, read);
    const { moved, commands } = this.cluster.nodeRedirectCounters();
    for (const runner of this.runners) {
      runner.observeNodeRedirects('seed', {
        at: this.now,
        movedByNode: moved,
        commandsByNode: commands,
        atByNode: {},
      });
    }
  }

  async quarantined(): Promise<string[]> {
    if (!this.store) return [];
    const page = await this.store.listPlacementActions('seed', { limit: 100 });
    return quarantinedShardIds(page.items, this.now);
  }

  async staleClients() {
    if (!this.store) return null;
    const page = await this.store.listPlacementActions('seed', { limit: 100 });
    return staleClientsOf(page.items, this.now);
  }

  factsPort(): PlacementFactsPort {
    return {
      placementOpenEvents: async () => [],
      placementIncidents: async () => ({ incidents: [], historyFrom: null }),
      readPlacementNodeFacts: async () => {
        const nodes = this.cluster.nodeReads();
        const each = <T>(value: T) => Object.fromEntries(nodes.map((node) => [node.id, value]));
        return {
          nodes,
          clusterStateOk: true,
          migrations: this.cluster.migrating() ? 'running' : 'none',
          persistence: each({ forkRunning: false }),
          replication: each({ replicasInSync: true }),
          pingP50Ms: each(1),
          memory: each({ usedBytes: 0, maxBytes: 0, policy: 'noeviction' }),
        };
      },
    };
  }

  async gate(
    runner: PlacementRunner,
    sourceShardId: string,
    targetShardIds: string[],
    moveCount: number,
    actionId?: string,
    moveBytes = 0,
    purpose: PlacementGatePurpose = 'approve',
    moves: readonly ConfirmedMove[] = [],
  ): Promise<PlacementGateResult> {
    const facts = await readPlacementGateFacts(
      this.factsPort(),
      this.epochs,
      'seed',
      {
        budget: await runner.budgetOf('seed', this.now),
        paused: this.paused,
        supported: true,
        sourceShardId,
        targetShardIds,
        moveCount,
        moveBytes,
        sourceTriggerFiredAt: this.now - 10 * 60_000,
        quarantinedShardIds: await this.quarantined(),
        churnSlots: null,
        movedShardIds: runner.movedShardsSince('seed', this.now - PLACEMENT_EPOCH_WINDOW_MS),
        actionMoves: actionId ? runner.movesOf('seed', actionId) : [],
      },
      this.now,
    );
    const exportBuffer = await this.exportBufferFacts(sourceShardId, moves);
    return placementGate(
      { ...facts, exportBuffer, staleClients: await this.staleClients() },
      this.settings,
      this.now,
      purpose,
    );
  }

  /** What the placement service reads for the export buffer check; none until a scenario turns it on. */
  private async exportBufferFacts(
    sourceShardId: string,
    moves: readonly ConfirmedMove[],
  ): Promise<PlacementExportFacts | null> {
    const limit = this.cluster.exportLimit;
    if (!limit || !this.store || moves.length === 0) return null;
    const page = await this.store.listPlacementActions('seed', { limit: 100 });
    // The rate takes the newest 20 started actions; an overrun hold reads every failed one of the day.
    const started = page.items
      .filter((action) => action.startedAt !== null)
      .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
      .slice(0, 20);
    const ended = page.items.filter(
      (action) =>
        ['failed', 'aborted', 'rollback_failed', 'rollback_blocked'].includes(action.state) &&
        (action.endedAt ?? this.now) >= this.now - PLACEMENT_EXPORT_OVERRUN_HOLD_MS,
    );
    const [read, failedRead] = await Promise.all([
      Promise.all(started.map((action) => this.store?.getPlacementAction(action.id))),
      Promise.all(ended.map((action) => this.store?.getPlacementAction(action.id))),
    ]);
    const steps = read.flatMap((each) => each?.steps ?? []);
    const failed = failedRead
      .flatMap((each) => each?.steps ?? [])
      .filter(
        (step) =>
          step.job?.exportOverrun !== undefined &&
          (step.job.exportOverrun.evidence === 'counter' ||
            step.job.exportOverrun.evidence === 'peak') &&
          step.sourceNodeId === sourceShardId &&
          step.endedAt !== null &&
          step.endedAt >= this.now - PLACEMENT_EXPORT_OVERRUN_HOLD_MS,
      )
      .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))[0];
    const address =
      this.cluster.nodeReads().find((node) => node.id === sourceShardId)?.address ?? sourceShardId;
    return {
      sourceAddr: address,
      sourceShardId,
      limit,
      sourceWriteBytesPerSecond: this.cluster.replicationRateOf(sourceShardId),
      rate: exportRateOf(steps),
      overrun:
        failed?.job?.exportOverrun && failed.endedAt !== null
          ? {
              at: failed.endedAt,
              hardBytes: failed.job.exportOverrun.hardBytes,
              softBytes: failed.job.exportOverrun.softBytes,
              softSeconds: failed.job.exportOverrun.softSeconds,
              peakBytes: failed.job.exportOverrun.peakBytes,
            }
          : null,
      moves: moves.map((move) => ({
        targetShardId: move.targetShardId,
        slots: move.ranges.reduce((total, [start, end]) => total + end - start + 1, 0),
        bytes: this.cluster.bytesOf(move.ranges),
        writeBytesPerSecond: this.cluster.writesOf(move.ranges),
      })),
    };
  }

  async planFor(runner: PlacementRunner, sourceShardId: string): Promise<RebalancePlan | null> {
    const { jobsUsed } = await runner.budgetOf('seed', this.now);
    const verdict = this.verdictFor(sourceShardId, jobsUsed);
    return verdict?.kind === 'plan' ? verdict : null;
  }

  verdictFor(sourceShardId: string, jobsUsed = 0): RebalanceVerdict | null {
    const { sample, tracker, hotShardIds } = this.simulation;
    const [verdict] = planRebalances(
      [{ hotShardId: sourceShardId, slots: tracker.slotsOf(sourceShardId) }],
      rebalanceShards(sample, new Set(hotShardIds)),
      [],
      rebalancePolicyOf(this.settings, jobsUsed),
    );
    return verdict ?? null;
  }
}

export interface PortOptions {
  name: string;
  connections: Record<string, string>;
  killAfterSend?: () => boolean;
}

export class EmulatedPort implements SlotMovePort {
  runner: PlacementRunner | null = null;
  dead = false;
  readonly events: Array<{ actionId: string; step: number }> = [];
  readonly resolved: string[] = [];
  readonly trips: Array<{ actionId: string; at: number; message: string }> = [];

  constructor(
    private readonly world: PlacementWorld,
    private readonly options: PortOptions,
  ) {}

  private get cluster() {
    return this.world.cluster;
  }

  private hang<T>(): Promise<T> {
    return new Promise<T>(() => undefined);
  }

  seedOf(connectionId: string): string {
    return this.options.connections[connectionId] ?? connectionId;
  }

  knows(): boolean {
    return !this.dead;
  }

  async prepareSlotMove(
    connectionId: string,
    shardId: string,
    confirmed: readonly ConfirmedMove[],
  ): Promise<SlotMovePrepared | RebalanceRunResult> {
    if (this.dead || !this.runner) return this.hang();
    if (this.runner.actionOpen(connectionId, false)) {
      return { status: 'blocked', blockedBy: 'migration_running' };
    }
    const plan = await this.world.planFor(this.runner, shardId);
    if (!plan) return { status: 'changed', reason: 'no_plan' };
    if (!sameMoves(plan, confirmed)) return { status: 'changed', reason: 'plan_changed' };
    if (!plan.moves.every((move) => this.cluster.owns(plan.sourceShardId, move.ranges))) {
      return { status: 'changed', reason: 'slots_moved' };
    }
    if (this.cluster.migrating()) return { status: 'blocked', blockedBy: 'migration_running' };
    const gate = await this.world.gate(
      this.runner,
      plan.sourceShardId,
      plan.moves.map((move) => move.targetShardId),
      plan.moves.length,
      undefined,
      0,
      'approve',
      plan.moves.map(({ targetShardId, ranges }) => ({ targetShardId, ranges })),
    );
    if (!gate.allowed) return { status: 'blocked', blockedBy: 'gate', blockers: gate.blockers };
    return {
      status: 'ready',
      plan,
      nodes: this.cluster.runNodes(),
      jobsBefore: jobNamesOf(this.cluster.report()),
      bytesPerKey: BYTES_PER_KEY,
    };
  }

  async readSlotMoves() {
    if (this.dead) return this.hang<{ report: RunReport; nodes: SlotMoveNode[] }>();
    return { report: this.cluster.report(), nodes: this.cluster.runNodes() };
  }

  async sendMigrateSlots(
    _connectionId: string,
    source: SlotMoveNode,
    move: { targetNodeId: string; ranges: Array<[number, number]> },
  ): Promise<SlotMoveCall> {
    if (this.dead) return this.hang();
    const sent = this.cluster.migrateSlots(source.id, move.targetNodeId, move.ranges);
    this.world.sent.push({
      at: this.world.now,
      by: this.options.name,
      command: 'MIGRATESLOTS',
      sourceNodeId: source.id,
      targetNodeId: move.targetNodeId,
      ...(sent.ok ? { bytes: sent.job.bytes, jobName: sent.job.jobName } : {}),
    });
    if (this.options.killAfterSend?.()) {
      this.dead = true;
      return this.hang();
    }
    return sent.ok ? { status: 'sent' } : { status: 'reply_error', message: sent.message };
  }

  async cancelSlotMigrations(_connectionId: string, source: SlotMoveNode): Promise<SlotMoveCall> {
    if (this.dead) return this.hang();
    this.cluster.cancelSlotMigrations(source.id);
    this.world.sent.push({
      at: this.world.now,
      by: this.options.name,
      command: 'CANCELSLOTMIGRATIONS',
      sourceNodeId: source.id,
    });
    return { status: 'sent' };
  }

  refusePlan(): void {}

  cancelBlocker() {
    return null;
  }

  slotMoveStarted(): void {}

  slotMoveEnded(): void {}

  sampleOf() {
    return null;
  }

  slotCpuOf(
    _connectionId: string,
    _nodeId: string,
    ranges: ReadonlyArray<[number, number]>,
  ): number | null {
    return this.cluster.slotCpuOf(ranges);
  }

  async readExportState(_connectionId: string, nodeId: string) {
    if (this.dead || !this.cluster.exportLimit) return null;
    return {
      bufferBytes: this.cluster.exportBufferOf(nodeId),
      disconnections: this.cluster.disconnections.get(nodeId) ?? 0,
    };
  }

  async readExportLimit() {
    return this.cluster.exportLimit;
  }

  async placementActionStarted(
    _connectionId: string,
    action: PlacementAction,
    step: PlacementStep,
  ): Promise<string | null> {
    this.events.push({ actionId: action.id, step: step.index });
    return `${this.options.name}-event-${this.events.length}`;
  }

  async placementActionEnded(action: PlacementAction): Promise<void> {
    this.resolved.push(action.id);
  }

  async placementStartSaved(action: PlacementAction): Promise<boolean> {
    return this.events.some((event) => event.actionId === action.id);
  }

  async placementActionOutcome(): Promise<void> {}

  async pingNode(_connectionId: string, nodeId: string, timeoutMs: number): Promise<number | null> {
    if (this.dead) return this.hang();
    const rtt = this.cluster.ping(nodeId);
    return rtt === null || rtt >= timeoutMs ? null : rtt;
  }

  keepPingClients(): void {}

  async placementGuardTripped(
    _connectionId: string,
    action: PlacementAction,
    message: string,
  ): Promise<void> {
    this.trips.push({ actionId: action.id, at: this.world.now, message });
  }
}
