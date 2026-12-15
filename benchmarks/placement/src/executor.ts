import type {
  PlacementAction,
  PlacementGatePurpose,
  PlacementGateResult,
  PlacementSettings,
  PlacementStep,
} from '@betterdb/shared';
import { rebalancePolicyOf, rebalanceShards } from './glue';
import { type LoadModel, TOTAL_SLOTS, slotCpu, slotKeys } from './model';
import {
  type ConfirmedMove,
  type MemoryAdapter,
  type NodeSlotStats,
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
  PlacementEpochs,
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
  state: 'running' | 'finished' | 'cancelled';
  foreign: boolean;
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
      if (job.state !== 'running' || job.finishAt > this.clock.now) continue;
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
    const job: EmulatedJob = {
      jobName: `${foreign ? 'ops' : 'job'}-${++this.count}`,
      sourceNodeId,
      targetNodeId,
      ranges: ranges.map(([start, end]) => [start, end]),
      bytes,
      startedAt: this.clock.now,
      finishAt: this.clock.now + Math.max(1_000, Math.ceil((bytes / BYTES_PER_SECOND) * 1000)),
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
          phase: 'snapshotting',
        })),
      finishedJobs: this.jobs.filter((job) => job.state === 'finished').map((job) => job.jobName),
      cancelledJobs: this.jobs.filter((job) => job.state === 'cancelled').map((job) => job.jobName),
      failed: [],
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
    return placementGate(
      { ...facts, staleClients: await this.staleClients() },
      this.settings,
      this.now,
      purpose,
    );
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
