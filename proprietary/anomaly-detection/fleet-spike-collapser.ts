import { AnomalyEvent, AnomalyType, MetricType, SEVERITY_RANK } from './types';

export interface FleetOutagePolicy {
  windowMs: number;
  minNodes: number;
  maxHoldMs: number;
  outageType: AnomalyType;
  recoveryType?: AnomalyType;
  describe(anomalyType: AnomalyType, affected: number, inScope: number): string;
}

export interface FleetSpikeOptions {
  windowMs: number;
  minFraction: number;
  minNodes: number;
  holdMs: number;
  outages?: Partial<Record<MetricType, FleetOutagePolicy>>;
}

export interface FleetSpikeDeps {
  now(): number;
  scopeOf(connectionId: string): string;
  registeredInScope(scope: string): number;
  polledInScope(scope: string, since: number): number;
  pollIntervalMs(): number;
  floorOf(metricType: MetricType): number;
  emit(anomaly: AnomalyEvent, notify: boolean, audience?: string[]): void;
  nodeKeyOf(connectionId: string): string;
  update(leader: AnomalyEvent): void;
  isLive(connectionId: string): boolean;
}

interface Grouping {
  windowMs: number;
  minNodes: number;
  minFraction: number;
  policy?: FleetOutagePolicy;
}

interface Episode {
  scope: string;
  start: number;
  findings: AnomalyEvent[];
  timer: ReturnType<typeof setTimeout>;
  recovered?: boolean;
}

interface Outage {
  leader: AnomalyEvent;
  example: string;
  scope: string;
  connections: Set<string>;
  nodes: Map<string, string>;
  minNodes: number;
  policy: FleetOutagePolicy;
}

interface Hold {
  leaderId: string;
  notified: Set<string>;
  severityRank: number;
  extremeValue: number;
  until: number;
  outage?: Outage;
  pauses: number;
  waiting: AnomalyEvent[];
}

export class FleetSpikeCollapser {
  private readonly episodes = new Map<string, Episode>();
  private readonly holds = new Map<string, Hold>();
  private closed = false;

  constructor(
    private readonly options: FleetSpikeOptions,
    private readonly deps: FleetSpikeDeps,
  ) {}

  offer(anomaly: AnomalyEvent): void {
    const scope = this.deps.scopeOf(anomaly.connectionId ?? '');
    const grouping = this.groupingOf(anomaly.metricType);
    if (grouping.policy && anomaly.anomalyType === grouping.policy.recoveryType) {
      this.endOutageIn(scope, anomaly.metricType, grouping.policy);
      this.closeNow(this.keyOf(scope, anomaly.metricType, grouping.policy.outageType));
    }
    if (grouping.policy?.recoveryType && anomaly.anomalyType === grouping.policy.outageType) {
      const recoveryKey = this.keyOf(scope, anomaly.metricType, grouping.policy.recoveryType);
      this.dropHold(recoveryKey);
      const recovering = this.episodes.get(recoveryKey);
      if (recovering) recovering.recovered = true;
      this.closeNow(recoveryKey);
    }
    if (
      this.closed ||
      grouping.windowMs <= 0 ||
      this.deps.registeredInScope(scope) < grouping.minNodes
    ) {
      this.deps.emit(anomaly, true);
      return;
    }
    const key = this.keyOf(scope, anomaly.metricType, anomaly.anomalyType);
    const hold = this.activeHold(key);
    if (hold && !this.escalates(anomaly, hold)) {
      if (hold.pauses > 0) {
        hold.waiting.push(anomaly);
        return;
      }
      anomaly.fleetEpisodeId = hold.leaderId;
      anomaly.fleetJoinedLate = true;
      if (hold.outage) {
        this.joinOutage(anomaly, hold, hold.outage);
        return;
      }
      const connectionId = anomaly.connectionId;
      if (connectionId === undefined || hold.notified.has(connectionId)) {
        this.deps.emit(anomaly, false);
        return;
      }
      hold.notified.add(connectionId);
      this.deps.emit(anomaly, false, [connectionId]);
      return;
    }
    this.addToEpisode(key, scope, [anomaly], grouping.windowMs);
  }

  hasPending(connectionId: string, metricType: MetricType, anomalyType: AnomalyType): boolean {
    const key = this.keyOf(this.deps.scopeOf(connectionId), metricType, anomalyType);
    const held = [...(this.episodes.get(key)?.findings ?? []), ...(this.holds.get(key)?.waiting ?? [])];
    return held.some((finding) => finding.connectionId === connectionId);
  }

  pendingOf(connectionId: string): AnomalyEvent[] {
    return [
      ...[...this.episodes.values()].flatMap((episode) => episode.findings),
      ...[...this.holds.values()].flatMap((hold) => hold.waiting),
    ].filter((finding) => finding.connectionId === connectionId);
  }

  endHoldLedBy(leaderId: string): void {
    for (const [key, hold] of [...this.holds]) {
      if (hold.leaderId === leaderId) this.dropHold(key, true);
    }
  }

  endOutageLedBy(leaderId: string): void {
    for (const [key, hold] of [...this.holds]) {
      if (hold.outage && hold.leaderId === leaderId) this.dropHold(key, true);
    }
  }

  pauseHoldLedBy(leaderId: string): void {
    for (const hold of this.holds.values()) {
      if (hold.leaderId === leaderId) hold.pauses += 1;
    }
  }

  resumeHoldLedBy(leaderId: string): void {
    for (const hold of [...this.holds.values()]) {
      if (hold.leaderId !== leaderId || hold.pauses === 0) continue;
      hold.pauses -= 1;
      if (hold.pauses === 0) hold.waiting.splice(0).forEach((finding) => this.offer(finding));
    }
  }

  forgetConnection(connectionId: string): AnomalyEvent[] {
    const dropped = this.pendingOf(connectionId);
    const kept = (finding: AnomalyEvent) => finding.connectionId !== connectionId;
    for (const hold of this.holds.values()) hold.waiting = hold.waiting.filter(kept);
    for (const [key, episode] of [...this.episodes]) {
      episode.findings = episode.findings.filter(kept);
      if (episode.findings.length > 0) continue;
      clearTimeout(episode.timer);
      this.episodes.delete(key);
    }
    return dropped;
  }

  flush(): void {
    this.closed = true;
    for (const key of [...this.holds.keys()]) this.dropHold(key);
    for (const [key, episode] of [...this.episodes]) {
      clearTimeout(episode.timer);
      this.close(key);
    }
  }

  private endOutageIn(scope: string, metricType: MetricType, policy: FleetOutagePolicy): void {
    const key = this.keyOf(scope, metricType, policy.outageType);
    this.dropHold(key);
    const open = this.episodes.get(key);
    if (open) open.recovered = true;
  }

  private dropHold(key: string, closeAtOnce = false): void {
    const hold = this.holds.get(key);
    if (!hold) return;
    this.holds.delete(key);
    const [first] = hold.waiting;
    if (!first) return;
    const grouping = this.groupingOf(first.metricType);
    this.addToEpisode(key, this.deps.scopeOf(first.connectionId ?? ''), hold.waiting, grouping.windowMs);
    if (closeAtOnce) this.closeNow(key);
  }

  private addToEpisode(key: string, scope: string, findings: AnomalyEvent[], windowMs: number): void {
    const open = this.episodes.get(key);
    if (open) {
      open.findings.push(...findings);
      return;
    }
    const timer = setTimeout(() => this.close(key), windowMs);
    timer.unref?.();
    this.episodes.set(key, { scope, start: this.deps.now(), findings: [...findings], timer });
  }

  private closeNow(key: string): void {
    const open = this.episodes.get(key);
    if (!open) return;
    clearTimeout(open.timer);
    this.close(key);
  }

  private keyOf(scope: string, metricType: MetricType, anomalyType: AnomalyType): string {
    return `${scope}\u0000${metricType}\u0000${anomalyType}`;
  }

  private groupingOf(metricType: MetricType): Grouping {
    const policy = this.options.outages?.[metricType];
    if (!policy) {
      return {
        windowMs: this.options.windowMs,
        minNodes: this.options.minNodes,
        minFraction: this.options.minFraction,
      };
    }
    return { windowMs: policy.windowMs, minNodes: policy.minNodes, minFraction: 0, policy };
  }

  private activeHold(key: string): Hold | undefined {
    const hold = this.holds.get(key);
    if (!hold) return undefined;
    if (this.deps.now() < hold.until && (!hold.outage || this.anyLive(hold.outage))) return hold;
    this.dropHold(key);
    return undefined;
  }

  private anyLive(outage: Outage): boolean {
    return [...outage.connections].some((connectionId) => this.deps.isLive(connectionId));
  }

  private escalates(anomaly: AnomalyEvent, hold: Hold): boolean {
    if (SEVERITY_RANK[anomaly.severity] > hold.severityRank) return true;
    const floor = this.deps.floorOf(anomaly.metricType);
    if (floor <= 0) return false;
    return anomaly.anomalyType === AnomalyType.DROP
      ? anomaly.value < hold.extremeValue - floor
      : anomaly.value > hold.extremeValue + floor;
  }

  private joinOutage(anomaly: AnomalyEvent, hold: Hold, outage: Outage): void {
    const connectionId = anomaly.connectionId;
    if (connectionId === undefined) {
      this.deps.emit(anomaly, false);
      return;
    }
    const audience = hold.notified.has(connectionId) ? undefined : [connectionId];
    hold.notified.add(connectionId);
    const counted = new Set([...outage.connections].map((id) => this.nodeOf(outage, id)));
    outage.connections.add(connectionId);
    const nodeKey = this.nodeOf(outage, connectionId);
    if (counted.has(nodeKey)) {
      this.deps.emit(anomaly, false, audience);
      return;
    }
    const { leader } = outage;
    const affected = counted.size + 1;
    leader.affectedConnections = affected;
    if (affected >= outage.minNodes) {
      const inScope = Math.max(
        affected,
        this.deps.polledInScope(outage.scope, this.deps.now() - this.deps.pollIntervalMs()),
      );
      leader.clusterWide = true;
      leader.scopeConnections = inScope;
      leader.message = `${outage.policy.describe(leader.anomalyType, affected, inScope)}. Example: ${outage.example}`;
    }
    this.deps.emit(anomaly, false, audience);
    this.deps.update(leader);
  }

  private nodeOf(outage: Outage, connectionId: string): string {
    const current = this.deps.nodeKeyOf(connectionId);
    const node = current === connectionId ? (outage.nodes.get(connectionId) ?? current) : current;
    outage.nodes.set(connectionId, node);
    return node;
  }

  private close(key: string): void {
    const episode = this.episodes.get(key);
    if (!episode) return;
    this.episodes.delete(key);
    const { metricType, anomalyType } = episode.findings[0];
    const grouping = this.groupingOf(metricType);
    const outage = grouping.policy?.outageType === anomalyType ? grouping.policy : undefined;
    const participants = this.firstPerNode(episode.findings);
    const affected = participants.length;
    const inScope = Math.max(
      affected,
      this.deps.polledInScope(episode.scope, episode.start - this.deps.pollIntervalMs()),
    );
    const clusterWide = affected >= grouping.minNodes && affected / inScope >= grouping.minFraction;
    if (!clusterWide && !outage) {
      episode.findings.forEach((finding) => this.deps.emit(finding, true));
      return;
    }
    const leader = episode.findings.reduce((best, finding) =>
      SEVERITY_RANK[finding.severity] > SEVERITY_RANK[best.severity] ? finding : best,
    );
    const example = leader.message;
    leader.affectedConnections = affected;
    if (clusterWide) {
      leader.clusterWide = true;
      leader.scopeConnections = inScope;
      leader.message = grouping.policy
        ? `${grouping.policy.describe(anomalyType, affected, inScope)}. Example: ${example}`
        : `${leader.metricType} ${leader.anomalyType} on ${affected} of ${inScope} nodes (cluster-wide). Example: ${example}`;
    }
    const audience = [
      ...new Set(
        episode.findings
          .map((finding) => finding.connectionId)
          .filter((id): id is string => id !== undefined && id !== leader.connectionId),
      ),
    ];
    this.deps.emit(leader, true, audience);
    episode.findings
      .filter((finding) => finding !== leader)
      .forEach((finding) => {
        finding.fleetEpisodeId = leader.id;
        this.deps.emit(finding, false);
      });
    if (episode.recovered) return;
    const connections = episode.findings
      .map((finding) => finding.connectionId)
      .filter((id): id is string => id !== undefined);
    this.holds.set(key, {
      leaderId: leader.id,
      notified: new Set([leader.connectionId, ...audience].filter((id): id is string => id !== undefined)),
      severityRank: SEVERITY_RANK[leader.severity],
      extremeValue: (leader.anomalyType === AnomalyType.DROP ? Math.min : Math.max)(
        ...episode.findings.map((finding) => finding.value),
      ),
      until: this.deps.now() + (outage ? outage.maxHoldMs : this.options.holdMs),
      outage: outage && {
        leader,
        example,
        scope: episode.scope,
        connections: new Set(connections),
        nodes: new Map(connections.map((id) => [id, this.deps.nodeKeyOf(id)])),
        minNodes: grouping.minNodes,
        policy: outage,
      },
      pauses: 0,
      waiting: [],
    });
  }

  private firstPerNode(findings: AnomalyEvent[]): AnomalyEvent[] {
    const seen = new Set<string | undefined>();
    return findings.filter((finding) => {
      const node = finding.connectionId === undefined ? undefined : this.deps.nodeKeyOf(finding.connectionId);
      if (seen.has(node)) return false;
      seen.add(node);
      return true;
    });
  }
}
