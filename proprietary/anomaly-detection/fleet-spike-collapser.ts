import { AnomalyEvent, AnomalyType, MetricType, SEVERITY_RANK } from './types';

export interface FleetSpikeOptions {
  windowMs: number;
  minFraction: number;
  minNodes: number;
  holdMs: number;
}

export interface FleetSpikeDeps {
  now(): number;
  scopeOf(connectionId: string): string;
  registeredInScope(scope: string): number;
  polledInScope(scope: string, since: number): number;
  pollIntervalMs(): number;
  floorOf(metricType: MetricType): number;
  emit(anomaly: AnomalyEvent, notify: boolean, audience?: string[]): void;
}

interface Episode {
  scope: string;
  start: number;
  findings: AnomalyEvent[];
  timer: ReturnType<typeof setTimeout>;
}

interface Hold {
  leaderId: string;
  notified: Set<string>;
  severityRank: number;
  extremeValue: number;
  until: number;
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
    if (
      this.closed ||
      this.options.windowMs <= 0 ||
      this.deps.registeredInScope(scope) < this.options.minNodes
    ) {
      this.deps.emit(anomaly, true);
      return;
    }
    const key = `${scope}\u0000${anomaly.metricType}\u0000${anomaly.anomalyType}`;
    const hold = this.activeHold(key);
    if (hold && !this.escalates(anomaly, hold)) {
      anomaly.fleetEpisodeId = hold.leaderId;
      anomaly.fleetJoinedLate = true;
      const connectionId = anomaly.connectionId;
      if (connectionId === undefined || hold.notified.has(connectionId)) {
        this.deps.emit(anomaly, false);
        return;
      }
      hold.notified.add(connectionId);
      this.deps.emit(anomaly, false, [connectionId]);
      return;
    }
    const open = this.episodes.get(key);
    if (open) {
      open.findings.push(anomaly);
      return;
    }
    const timer = setTimeout(() => this.close(key), this.options.windowMs);
    timer.unref?.();
    this.episodes.set(key, { scope, start: this.deps.now(), findings: [anomaly], timer });
  }

  flush(): void {
    this.closed = true;
    for (const [key, episode] of [...this.episodes]) {
      clearTimeout(episode.timer);
      this.close(key);
    }
  }

  private activeHold(key: string): Hold | undefined {
    const hold = this.holds.get(key);
    if (!hold) return undefined;
    if (this.deps.now() < hold.until) return hold;
    this.holds.delete(key);
    return undefined;
  }

  private escalates(anomaly: AnomalyEvent, hold: Hold): boolean {
    if (SEVERITY_RANK[anomaly.severity] > hold.severityRank) return true;
    const floor = this.deps.floorOf(anomaly.metricType);
    if (floor <= 0) return false;
    return anomaly.anomalyType === AnomalyType.DROP
      ? anomaly.value < hold.extremeValue - floor
      : anomaly.value > hold.extremeValue + floor;
  }

  private close(key: string): void {
    const episode = this.episodes.get(key);
    if (!episode) return;
    this.episodes.delete(key);
    const participants = this.firstPerConnection(episode.findings);
    const affected = participants.length;
    const inScope = Math.max(
      affected,
      this.deps.polledInScope(episode.scope, episode.start - this.deps.pollIntervalMs()),
    );
    const clusterWide =
      affected >= this.options.minNodes && affected / inScope >= this.options.minFraction;
    if (!clusterWide) {
      episode.findings.forEach((finding) => this.deps.emit(finding, true));
      return;
    }
    const leader = participants.reduce((best, finding) =>
      SEVERITY_RANK[finding.severity] > SEVERITY_RANK[best.severity] ? finding : best,
    );
    const example = leader.message;
    leader.severity = episode.findings.reduce(
      (top, finding) => (SEVERITY_RANK[finding.severity] > SEVERITY_RANK[top] ? finding.severity : top),
      leader.severity,
    );
    leader.clusterWide = true;
    leader.affectedConnections = affected;
    leader.scopeConnections = inScope;
    leader.message = `${leader.metricType} ${leader.anomalyType} on ${affected} of ${inScope} nodes (cluster-wide). Example: ${example}`;
    const audience = participants
      .map((finding) => finding.connectionId)
      .filter((id): id is string => id !== undefined && id !== leader.connectionId);
    this.deps.emit(leader, true, audience);
    episode.findings
      .filter((finding) => finding !== leader)
      .forEach((finding) => {
        finding.fleetEpisodeId = leader.id;
        this.deps.emit(finding, false);
      });
    this.holds.set(key, {
      leaderId: leader.id,
      notified: new Set([leader.connectionId, ...audience].filter((id): id is string => id !== undefined)),
      severityRank: SEVERITY_RANK[leader.severity],
      extremeValue: (leader.anomalyType === AnomalyType.DROP ? Math.min : Math.max)(
        ...episode.findings.map((finding) => finding.value),
      ),
      until: this.deps.now() + this.options.holdMs,
    });
  }

  private firstPerConnection(findings: AnomalyEvent[]): AnomalyEvent[] {
    const seen = new Set<string | undefined>();
    return findings.filter((finding) => {
      if (seen.has(finding.connectionId)) return false;
      seen.add(finding.connectionId);
      return true;
    });
  }
}
