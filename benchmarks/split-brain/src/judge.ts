import {
  type ClusterNode,
  type DivergenceGroup,
  type DivergenceKind,
  type DivergenceRoundResult,
  type MembershipSide,
  type OpenDivergence,
  PARTIAL_MEMBERSHIP_MIN_AGE_MS,
  type PartialMembership,
  TOPOLOGY_DIVERGENCE_MAX_MIGRATION_CHECKS,
  type TopologyDivergenceMonitor,
  type TrackedDisagreement,
  confirmedDisagreements,
  divergenceSeverity,
  groupDivergences,
  inheritedPartialMemberships,
  membershipSides,
  migrationTouchesSlots,
  outranksSeverity,
  partialMembershipNodeId,
  partiallyKnownNodes,
  renamedPartialMemberships,
  settleOpenDivergences,
  unclaimedByPartialMembership,
} from './product';

export interface JudgeOptions {
  minRounds: number;
  nodeTimeoutMs: number;
  membershipMinAgeMs: number;
  partialMinAgeMs?: number;
  kinds?: ReadonlySet<DivergenceKind>;
}

export interface OwnerMigrations {
  self: ClusterNode | null;
  jobs: Record<string, string>[];
}

export type MigrationReader = (ownerId: string, seen: ClusterNode | null) => Promise<OwnerMigrations | null>;

export type EventType = 'topology_divergence' | 'partial_membership';

export interface RaisedEvent {
  at: number;
  type: EventType;
  signature: string;
  severity: string;
  kinds: DivergenceKind[];
  dissent: string[];
  others: string[];
  replaces: boolean;
}

export interface JudgedRound {
  groups: DivergenceGroup[];
  partial: PartialMembership[];
  raised: RaisedEvent[];
  closed: string[];
  open: string[];
}

export type JudgedMonitor = Pick<TopologyDivergenceMonitor, 'restart' | 'recount'>;

const PARTIAL_SEVERITY = 'warning';

export function parseSlotMigrationJobs(raw: unknown): Record<string, string>[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((job) => {
    const fields: Record<string, string> = {};
    if (Array.isArray(job)) {
      for (let i = 0; i + 1 < job.length; i += 2) fields[String(job[i])] = String(job[i + 1]);
    }
    return fields;
  });
}

class EventStore<G extends { signature: string }> {
  readonly open = new Map<string, OpenDivergence<G>>();
  readonly events = new Map<string, string>();
}

interface Settling<G extends { signature: string }> {
  store: EventStore<G>;
  type: EventType;
  confirmed: G[];
  observed: G[];
  pendingSignatures: ReadonlySet<string>;
  superseded: string[];
  severityOf: (finding: G) => string;
  eventOf: (finding: G) => Omit<RaisedEvent, 'at' | 'type' | 'signature' | 'severity' | 'replaces'>;
}

export class Judge {
  private readonly divergence = new EventStore<DivergenceGroup>();
  private readonly partial = new EventStore<PartialMembership>();
  private readonly settled = new Set<string>();
  private partialRound: { found: PartialMembership[]; sides: Map<string, MembershipSide> } | null = null;

  constructor(
    private readonly monitor: JudgedMonitor,
    private readonly options: JudgeOptions,
  ) {}

  async observe(round: DivergenceRoundResult, readMigrations: MigrationReader): Promise<JudgedRound> {
    const { minRounds, kinds } = this.options;
    const counted = () => (kinds ? round.disagreements.filter((d) => kinds.has(d.kind)) : round.disagreements);
    const comparable = round.status === 'ok';
    const countsFailures = counted().some((d) => d.kind === 'failure_flags');
    const rule = {
      minRounds,
      minAgeMs: {
        failure_flags: countsFailures ? this.options.nodeTimeoutMs : 0,
        membership: this.options.membershipMinAgeMs,
      },
    };

    const partial = this.partialMembershipOf(round, counted);
    for (const key of partial.flatMap((finding) => finding.slotDisputeKeys)) {
      this.monitor.restart(round.clusterKey, key);
      this.settled.delete(key);
    }
    const unclaimed = unclaimedByPartialMembership(counted(), partial);
    const confirmed = comparable
      ? await this.withoutMigratingSlots(
          round,
          counted(),
          confirmedDisagreements(unclaimed, round.at, rule),
          readMigrations,
        )
      : [];
    const groups = groupDivergences(confirmed);
    const observedGroups = groupDivergences(unclaimed);
    const silent = new Set(round.unanswered);
    const answered = new Set(round.observers.filter((nodeId) => !silent.has(nodeId)));

    const divergence = this.settle(round, {
      store: this.divergence,
      type: 'topology_divergence',
      confirmed: groups,
      observed: observedGroups,
      pendingSignatures: new Set(observedGroups.map((group) => group.signature)),
      superseded: groups
        .filter((group) => {
          const raised = this.divergence.events.get(group.signature);
          return !!raised && outranksSeverity(divergenceSeverity(group), raised as never);
        })
        .map((group) => group.signature),
      severityOf: divergenceSeverity,
      eventOf: (group) => ({
        kinds: [...new Set(group.disagreements.map((d) => d.kind))].sort(),
        dissent: group.dissent,
        others: group.others,
      }),
    });
    const partialEvents = this.settle(round, {
      store: this.partial,
      type: 'partial_membership',
      confirmed: comparable ? partial.filter((finding) => finding.confirmed) : [],
      observed: partial,
      pendingSignatures: new Set([
        ...partial.map((finding) => finding.signature),
        ...inheritedPartialMemberships(this.partial.open, partial),
      ]),
      superseded: comparable ? renamedPartialMemberships(this.partial.open, partial, answered) : [],
      severityOf: () => PARTIAL_SEVERITY,
      eventOf: (finding) => ({
        kinds: ['membership'],
        dissent: [finding.nodeId],
        others: finding.knownBy.map((peer) => peer.nodeId),
      }),
    });

    return {
      groups,
      partial,
      raised: [...divergence.raised, ...partialEvents.raised],
      closed: [...divergence.closed, ...partialEvents.closed],
      open: [...this.divergence.events.keys(), ...this.partial.events.keys()],
    };
  }

  private settle<G extends { signature: string }>(
    round: DivergenceRoundResult,
    settling: Settling<G>,
  ): { raised: RaisedEvent[]; closed: string[] } {
    const { store, confirmed } = settling;
    const closed: string[] = [];
    const superseded = new Set<string>();
    for (const signature of settling.superseded) {
      if (!store.events.delete(signature)) continue;
      superseded.add(signature);
    }
    const kept = settleOpenDivergences({
      open: store.open,
      openSignatures: [...store.events.keys()],
      confirmed,
      pendingSignatures: settling.pendingSignatures,
      comparable: round.status === 'ok',
      at: round.at,
      minRounds: this.options.minRounds,
    });

    const raised: RaisedEvent[] = [];
    const current = new Set(confirmed.map((finding) => finding.signature));
    for (const finding of confirmed) {
      if (store.events.has(finding.signature)) continue;
      const severity = settling.severityOf(finding);
      store.events.set(finding.signature, severity);
      raised.push({
        at: round.at,
        type: settling.type,
        signature: finding.signature,
        severity,
        ...settling.eventOf(finding),
        replaces: superseded.has(finding.signature),
      });
    }
    for (const signature of superseded) {
      if (!store.events.has(signature)) closed.push(signature);
    }
    for (const signature of [...store.events.keys()]) {
      if (current.has(signature) || kept.has(signature)) continue;
      store.events.delete(signature);
      closed.push(signature);
    }

    for (const finding of confirmed) {
      if (store.events.has(finding.signature) && !store.open.get(finding.signature)?.group) {
        store.open.set(finding.signature, { group: finding, confirmedAt: round.at, lastCountedAt: round.at, clean: 0 });
      }
    }
    for (const finding of settling.observed) {
      const entry = store.open.get(finding.signature);
      if (entry && !entry.group && store.events.has(finding.signature)) entry.observed = finding;
    }
    return { raised, closed };
  }

  private partialMembershipOf(
    round: DivergenceRoundResult,
    counted: () => TrackedDisagreement[],
  ): PartialMembership[] {
    const previous = this.partialRound;
    if (round.status !== 'ok') {
      const tracked = new Set(counted().map((disagreement) => disagreement.key));
      const stillTracked = (finding: PartialMembership) => finding.disagreementKeys.some((key) => tracked.has(key));
      const held = (previous?.found ?? []).filter(stillTracked);
      this.partialRound = { found: held, sides: previous?.sides ?? new Map() };
      return held;
    }
    const found = this.partiallyKnownNodesOf(round, counted());
    const sides = membershipSides(counted(), found, round.at, previous?.sides);
    const switched = [...sides].filter(([key, side]) => (previous?.sides.get(key) ?? side) !== side);
    if (switched.length > 0) {
      this.monitor.recount(
        round,
        switched.map(([key]) => key),
      );
    }
    const recounted = switched.length > 0 ? this.partiallyKnownNodesOf(round, counted()) : found;
    this.partialRound = { found: recounted, sides };
    return recounted;
  }

  private partiallyKnownNodesOf(round: DivergenceRoundResult, disagreements: TrackedDisagreement[]): PartialMembership[] {
    const openNodeIds = [...this.partial.events.keys()]
      .map(partialMembershipNodeId)
      .filter((nodeId): nodeId is string => nodeId !== null);
    return partiallyKnownNodes({
      disagreements,
      sightings: round.sightings,
      nodes: round.nodes,
      selves: round.selves,
      at: round.at,
      minRounds: this.options.minRounds,
      minAgeMs: this.options.partialMinAgeMs ?? PARTIAL_MEMBERSHIP_MIN_AGE_MS,
      openNodeIds: new Set(openNodeIds),
    });
  }

  private async withoutMigratingSlots(
    round: DivergenceRoundResult,
    counted: TrackedDisagreement[],
    confirmed: TrackedDisagreement[],
    readMigrations: MigrationReader,
  ): Promise<TrackedDisagreement[]> {
    const keys = new Set(counted.map((d) => d.key));
    for (const key of [...this.settled]) {
      if (!keys.has(key)) this.settled.delete(key);
    }
    const unchecked = confirmed.filter((d) => d.kind === 'slot_owner' && !this.settled.has(d.key));
    if (unchecked.length === 0) return confirmed;

    const due = unchecked.slice(0, TOPOLOGY_DIVERGENCE_MAX_MIGRATION_CHECKS);
    const waiting = new Set(unchecked.slice(TOPOLOGY_DIVERGENCE_MAX_MIGRATION_CHECKS).map((d) => d.key));
    const ownerIds = [...new Set(due.flatMap((d) => d.subjectIds.slice(0, 2)))];
    const owners = new Map<string, OwnerMigrations>();
    for (const id of ownerIds) {
      const seen = round.selves.get(id) ?? null;
      const read = round.nodes.has(id) ? await readMigrations(id, seen) : null;
      owners.set(id, read ?? { self: seen, jobs: [] });
    }
    for (const dispute of due) {
      const migrating = dispute.subjectIds.slice(0, 2).some((id) => {
        const owner = owners.get(id);
        return owner ? migrationTouchesSlots(dispute.slots ?? [], owner.self, owner.jobs) : false;
      });
      if (!migrating) {
        this.settled.add(dispute.key);
        continue;
      }
      waiting.add(dispute.key);
      this.monitor.restart(round.clusterKey, dispute.key);
    }
    return confirmed.filter((d) => !waiting.has(d.key));
  }
}
