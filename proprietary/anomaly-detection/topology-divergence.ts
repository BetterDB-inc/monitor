import { toClusterNodeRef } from '@app/cluster/node-ref';
import type { ClusterNode } from '@app/common/types/metrics.types';

const ROLE_RECOVERY_ROUNDS = 2;

export type DivergenceKind = 'slot_owner' | 'config_epoch' | 'failure_flags' | 'membership' | 'role';

export interface TopologyView {
  observerId: string;
  nodes: ClusterNode[];
}

export interface DivergencePosition {
  value: string;
  observers: string[];
}

export interface TopologyDisagreement {
  key: string;
  kind: DivergenceKind;
  subjectIds: string[];
  slots?: number[][];
  positions: DivergencePosition[];
}

export interface SlotStreak {
  slots: number[][];
  firstSeenAt: number;
  rounds: number;
}

export interface GapStreak {
  firstSeenAt: number;
  lastAnsweredAt: number;
  rounds: number;
}

export type MembershipGap = 'missing' | 'handshake' | 'noaddr';

export interface LackingObserver {
  observer: string;
  status: MembershipGap;
}

export interface TrackedDisagreement extends TopologyDisagreement {
  firstSeenAt: number;
  lastSeenAt: number;
  rounds: number;
  slotStreaks?: SlotStreak[];
  gapStreaks?: Record<string, GapStreak>;
}

export interface DivergenceRound {
  at: number;
  disagreements: TopologyDisagreement[];
  unanswered: string[];
  views: number;
  members?: ReadonlyMap<string, ReadonlySet<string>>;
  failing?: ReadonlySet<string>;
  roleAgreed?: ReadonlySet<string>;
}

export interface ConfirmationRule {
  minRounds: number;
  minAgeMs?: Partial<Record<DivergenceKind, number>>;
}

export interface DivergenceGroup {
  signature: string;
  dissent: string[];
  others: string[];
  disagreements: TrackedDisagreement[];
}

export const TOPOLOGY_DIVERGENCE_BLIND_MS = 5 * 60_000;
export const TOPOLOGY_DIVERGENCE_SIGNATURE_PREFIX = 'topology_divergence:';
export const UNASSIGNED_SLOT_OWNER = 'unassigned';

const KNOWN_MEMBER = 'known';
const FAILING_FLAGS = ['fail', 'fail?'];
const SLOT_COUNT = 16384;
const SLOTS_PER_STEP = 256;
const DURATION_UNITS: Array<[string, number]> = [
  ['d', 86_400],
  ['h', 3_600],
  ['m', 60],
];
const FINISHED_MIGRATION_STATES = ['success', 'failed', 'cancelled'];

export type FailureVote = 'fail' | 'fail?' | 'ok';

type MemberStatus = typeof KNOWN_MEMBER | 'handshake' | 'noaddr';

export type Steps<T> = Generator<void, T, void>;

interface ViewIndex {
  observerId: string;
  known: Map<string, ClusterNode>;
  status: Map<string, MemberStatus>;
}

export function compareText(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

export function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(compareText);
}

function hostPort(address: string): string {
  return address.split('@')[0];
}

function statusOf(node: ClusterNode): MemberStatus {
  if (node.flags.includes('handshake')) return 'handshake';
  return node.flags.includes('noaddr') ? 'noaddr' : KNOWN_MEMBER;
}

export function isKnownMember(node: ClusterNode): boolean {
  return statusOf(node) === KNOWN_MEMBER;
}

export function isFlaggedFailing(node: ClusterNode): boolean {
  return node.flags.some((flag) => FAILING_FLAGS.includes(flag));
}

export function failureVoteOf(observerId: string, node: ClusterNode): FailureVote | null {
  if (node.id === observerId || !isKnownMember(node)) return null;
  if (!isFlaggedFailing(node)) return 'ok';
  return node.flags.includes('fail') ? 'fail' : 'fail?';
}

function finish<T>(steps: Steps<T>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

function* knownIdsByAddress(views: TopologyView[]): Steps<Map<string, Set<string>>> {
  const idsByAddress = new Map<string, Set<string>>();
  for (const view of views) {
    for (const node of view.nodes) {
      if (!isKnownMember(node)) continue;
      const address = hostPort(node.address);
      const ids = idsByAddress.get(address);
      if (ids) ids.add(node.id);
      else idsByAddress.set(address, new Set([node.id]));
    }
    yield;
  }
  return idsByAddress;
}

function* indexViews(views: TopologyView[]): Steps<ViewIndex[]> {
  let idsByAddress: Map<string, Set<string>> | undefined;
  const indexes: ViewIndex[] = [];
  for (const view of views) {
    const known = new Map<string, ClusterNode>();
    const status = new Map<string, MemberStatus>();
    const handshakes: ClusterNode[] = [];
    for (const node of view.nodes) {
      const nodeStatus = statusOf(node);
      if (nodeStatus === KNOWN_MEMBER) {
        known.set(node.id, node);
        status.set(node.id, KNOWN_MEMBER);
      } else if (nodeStatus === 'handshake') {
        handshakes.push(node);
      } else if (!status.has(node.id)) {
        status.set(node.id, 'noaddr');
      }
    }
    if (handshakes.length > 0) idsByAddress ??= yield* knownIdsByAddress(views);
    for (const node of handshakes) {
      const ids = idsByAddress?.get(hostPort(node.address));
      if (ids?.size !== 1) continue;
      const [realId] = ids;
      if (!status.has(realId)) status.set(realId, 'handshake');
    }
    indexes.push({ observerId: view.observerId, known, status });
    yield;
  }
  return indexes;
}

function positionsOf(votes: Map<string, string[]>): DivergencePosition[] {
  return [...votes.entries()]
    .map(([value, observers]) => ({ value, observers: sortedUnique(observers) }))
    .sort((a, b) => compareText(a.value, b.value));
}

function vote(votes: Map<string, string[]>, value: string, observerId: string): void {
  const observers = votes.get(value);
  if (observers) observers.push(observerId);
  else votes.set(value, [observerId]);
}

function* perNodeDisagreements(indexes: ViewIndex[]): Steps<TopologyDisagreement[]> {
  const subjects = sortedUnique(indexes.flatMap((index) => [...index.known.keys()]));
  const found: TopologyDisagreement[] = [];

  for (const subject of subjects) {
    const membership = new Map<string, string[]>();
    const epochs = new Map<string, string[]>();
    const failures = new Map<string, string[]>();
    const roles = new Map<string, string[]>();
    const selfNode = indexes.find((index) => index.observerId === subject)?.known.get(subject);
    const canCompareRole =
      !!selfNode && !isFlaggedFailing(selfNode) && toClusterNodeRef(selfNode).role !== 'unknown';

    for (const index of indexes) {
      vote(membership, index.status.get(subject) ?? 'missing', index.observerId);
      const node = index.known.get(subject);
      if (!node) continue;
      vote(epochs, String(node.configEpoch), index.observerId);
      if (canCompareRole && !isFlaggedFailing(node) && node.configEpoch >= selfNode.configEpoch) {
        const role = toClusterNodeRef(node).role;
        if (role !== 'unknown') vote(roles, role, index.observerId);
      }
      if (index.observerId === subject) continue;
      vote(failures, isFlaggedFailing(node) ? 'failing' : 'ok', index.observerId);
    }

    const kinds: Array<[DivergenceKind, Map<string, string[]>]> = [
      ['membership', membership],
      ['config_epoch', epochs],
      ['failure_flags', failures],
      ['role', roles],
    ];
    for (const [kind, votes] of kinds) {
      if (votes.size < 2) continue;
      found.push({ key: `${kind}:${subject}`, kind, subjectIds: [subject], positions: positionsOf(votes) });
    }
    yield;
  }

  return found;
}

function slotOwners(index: ViewIndex, ids: Map<string, number>, epochs: Float64Array): Int32Array {
  const owners = new Int32Array(SLOT_COUNT).fill(-1);
  epochs.fill(-1);
  const claimants = [...index.known.values()]
    .filter((node) => node.slots.length > 0)
    .sort((a, b) => compareText(a.id, b.id));
  for (const node of claimants) {
    let ordinal = ids.get(node.id);
    if (ordinal === undefined) {
      ordinal = ids.size;
      ids.set(node.id, ordinal);
    }
    for (const [start, end = start] of node.slots) {
      const last = Math.min(end, SLOT_COUNT - 1);
      for (let slot = Math.max(start, 0); slot <= last; slot++) {
        if (node.configEpoch <= epochs[slot]) continue;
        owners[slot] = ordinal;
        epochs[slot] = node.configEpoch;
      }
    }
  }
  return owners;
}

function slotDisputeKey(owners: string, nth: number): string {
  return `slot_owner:${owners}${nth > 1 ? `#${nth}` : ''}`;
}

function slotDisputeOwners(disagreement: TopologyDisagreement): string {
  return sortedUnique(disagreement.positions.map((position) => position.value)).join('|');
}

interface SlotDispute {
  owners: string;
  slots: number[][];
  votes: Map<string, string[]>;
}

function* slotDisagreements(indexes: ViewIndex[]): Steps<TopologyDisagreement[]> {
  const ids = new Map<string, number>();
  const epochs = new Float64Array(SLOT_COUNT);
  const owners: Int32Array[] = [];
  for (const index of indexes) {
    owners.push(slotOwners(index, ids, epochs));
    yield;
  }
  const names = [...ids.keys()];
  const nameOf = (ordinal: number) => (ordinal < 0 ? UNASSIGNED_SLOT_OWNER : names[ordinal]);
  const claims = new Map<string, SlotDispute>();
  let before: SlotDispute | undefined;

  for (let slot = 0; slot < SLOT_COUNT; slot++) {
    if (slot % SLOTS_PER_STEP === 0) yield;
    const first = owners[0][slot];
    if (owners.every((view) => view[slot] === first)) {
      before = undefined;
      continue;
    }

    let dispute = before && owners.every((view) => view[slot] === view[slot - 1]) ? before : undefined;
    if (!dispute) {
      const claim = owners.map((view) => view[slot]).join(',');
      dispute = claims.get(claim);
      if (!dispute) {
        const votes = new Map<string, string[]>();
        owners.forEach((view, at) => vote(votes, nameOf(view[slot]), indexes[at].observerId));
        dispute = { owners: sortedUnique([...votes.keys()]).join('|'), slots: [], votes };
        claims.set(claim, dispute);
      }
    }
    before = dispute;
    const lastRange = dispute.slots[dispute.slots.length - 1];
    if (lastRange && lastRange[1] === slot - 1) lastRange[1] = slot;
    else dispute.slots.push([slot, slot]);
  }

  const sameOwners = new Map<string, number>();
  return [...claims.values()].map((dispute) => {
    const nth = (sameOwners.get(dispute.owners) ?? 0) + 1;
    sameOwners.set(dispute.owners, nth);
    const positions = positionsOf(dispute.votes);
    return {
      key: slotDisputeKey(dispute.owners, nth),
      kind: 'slot_owner' as const,
      subjectIds: positions.map((position) => position.value).filter((value) => value !== UNASSIGNED_SLOT_OWNER),
      slots: dispute.slots,
      positions,
    };
  });
}

export function* compareTopologyViewsInSteps(views: TopologyView[]): Steps<TopologyDisagreement[]> {
  if (views.length < 2) return [];
  const indexes = yield* indexViews(views);
  const perNode = yield* perNodeDisagreements(indexes);
  const perSlot = yield* slotDisagreements(indexes);
  return [...perNode, ...perSlot].sort((a, b) => compareText(a.key, b.key));
}

export function compareTopologyViews(views: TopologyView[]): TopologyDisagreement[] {
  return finish(compareTopologyViewsInSteps(views));
}

export function intersectSlotRanges(a: number[][], b: number[][]): number[][] {
  const shared: number[][] = [];
  for (const [aStart, aEnd = aStart] of a) {
    for (const [bStart, bEnd = bStart] of b) {
      const start = Math.max(aStart, bStart);
      const end = Math.min(aEnd, bEnd);
      if (start <= end) shared.push([start, end]);
    }
  }
  return shared.sort((x, y) => x[0] - y[0]);
}

export function slotRangesOverlap(a: number[][], b: number[][]): boolean {
  return a.some(([aStart, aEnd = aStart]) => b.some(([bStart, bEnd = bStart]) => aStart <= bEnd && bStart <= aEnd));
}

export function countSlots(ranges: number[][]): number {
  return ranges.reduce((total, [start, end = start]) => total + end - start + 1, 0);
}

export function countSharedSlots(a: number[][], b: number[][]): number {
  const left = mergeSlotRanges(a);
  const right = mergeSlotRanges(b);
  let shared = 0;
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    const start = Math.max(left[i][0], right[j][0]);
    const end = Math.min(left[i][1], right[j][1]);
    if (start <= end) shared += end - start + 1;
    if (left[i][1] < right[j][1]) i += 1;
    else j += 1;
  }
  return shared;
}

export function mergeSlotRanges(ranges: ReadonlyArray<ReadonlyArray<number>>): number[][] {
  const merged: number[][] = [];
  for (const [start, end = start] of [...ranges].sort((x, y) => x[0] - y[0])) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

function subtractSlotRanges(from: number[][], taken: number[][]): number[][] {
  const gone = mergeSlotRanges(taken);
  const left: number[][] = [];
  for (const [start, end = start] of from) {
    let next = start;
    for (const [goneStart, goneEnd] of gone) {
      if (goneEnd < next || goneStart > end) continue;
      if (goneStart > next) left.push([next, goneStart - 1]);
      next = goneEnd + 1;
    }
    if (next <= end) left.push([next, end]);
  }
  return left;
}

export function parseSlotRangeList(text: string | undefined): number[][] {
  return (text ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .map((range) => range.split('-').map(Number))
    .filter((range) => range.every(Number.isInteger))
    .map(([start, end = start]) => [start, end]);
}

export function migrationTouchesSlots(
  slots: number[][],
  self: ClusterNode | null,
  jobs: ReadonlyArray<Record<string, string>>,
): boolean {
  const marked = [...(self?.migratingSlots ?? []), ...(self?.importingSlots ?? [])].map(({ slot }) => [slot, slot]);
  const moving = jobs
    .filter((job) => !FINISHED_MIGRATION_STATES.includes(job.state))
    .flatMap((job) => parseSlotRangeList(job.slot_ranges));
  return intersectSlotRanges(slots, [...marked, ...moving]).length > 0;
}

function dissentCandidates(disagreement: TopologyDisagreement): string[][] {
  const largest = Math.max(...disagreement.positions.map((position) => position.observers.length));
  return disagreement.positions
    .filter((position) => position.observers.length === largest)
    .map((majority) =>
      sortedUnique(
        disagreement.positions.filter((position) => position !== majority).flatMap((position) => position.observers),
      ),
    )
    .sort((a, b) => compareText(a.join(','), b.join(',')));
}

export function membersByObserver(views: TopologyView[]): Map<string, Set<string>> {
  return new Map(
    views.map((view) => {
      const listed = view.nodes.filter(isKnownMember).map((node) => node.id);
      return [view.observerId, new Set([view.observerId, ...listed])];
    }),
  );
}

export function failingForEveryView(views: TopologyView[]): Set<string> {
  const flagged = new Map<string, boolean>();
  for (const view of views) {
    for (const node of view.nodes) {
      if (node.id === view.observerId || !isKnownMember(node)) continue;
      flagged.set(node.id, (flagged.get(node.id) ?? true) && isFlaggedFailing(node));
    }
  }
  return new Set([...flagged].filter(([, failing]) => failing).map(([id]) => id));
}

/**
 * Subjects whose self-view is healthy and confirmed by at least one eligible peer
 * reporting the same role at >= the subject's configEpoch.
 */
export function roleAgreedSubjects(views: TopologyView[]): Set<string> {
  const selfById = new Map<string, ClusterNode>();
  for (const view of views) {
    const selfNode = view.nodes.find((node) => node.id === view.observerId && isKnownMember(node));
    if (selfNode) selfById.set(view.observerId, selfNode);
  }
  const agreed = new Set<string>();
  for (const [subject, selfNode] of selfById) {
    if (isFlaggedFailing(selfNode)) continue;
    const selfRole = toClusterNodeRef(selfNode).role;
    if (selfRole === 'unknown') continue;
    const hasAgreeingPeer = views.some((view) => {
      if (view.observerId === subject) return false;
      const peerNode = view.nodes.find((node) => node.id === subject && isKnownMember(node));
      if (!peerNode || isFlaggedFailing(peerNode) || peerNode.configEpoch < selfNode.configEpoch) return false;
      return toClusterNodeRef(peerNode).role === selfRole;
    });
    if (hasAgreeingPeer) agreed.add(subject);
  }
  return agreed;
}

export function lackingObservers(disagreement: TopologyDisagreement): LackingObserver[] {
  return disagreement.positions
    .filter((position) => position.value !== KNOWN_MEMBER)
    .flatMap((position) =>
      position.observers.map((observer) => ({ observer, status: position.value as MembershipGap })),
    );
}

export function durationOf(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const unit = DURATION_UNITS.find(([, size]) => seconds >= 2 * size);
  return unit ? `${Math.floor(seconds / unit[1])}${unit[0]}` : `${seconds}s`;
}

export function dissentOf(disagreement: TopologyDisagreement): string[] {
  return dissentCandidates(disagreement)[0] ?? [];
}

export class DivergenceTracker {
  private readonly entries = new Map<string, TrackedDisagreement>();

  observe(round: DivergenceRound): void {
    const comparable = round.views >= 2;
    const { seen, joined } = this.matchToEntries(comparable ? round.disagreements : []);
    const unanswered = new Set(round.unanswered);
    for (const [key, disagreement] of seen) {
      this.entries.set(key, this.advance({ ...disagreement, key }, round.at, unanswered));
    }

    for (const [key, entry] of this.entries) {
      if (seen.has(key)) continue;
      const answeringSides = entry.positions.filter((position) =>
        position.observers.some((observer) => !unanswered.has(observer)),
      ).length;
      const holdsRoleWithoutAgreement =
        entry.kind === 'role' &&
        (round.roleAgreed !== undefined
          ? entry.subjectIds.some((subject) => !round.roleAgreed!.has(subject))
          : entry.subjectIds.some((subject) => unanswered.has(subject) && !round.failing?.has(subject)));
      const unseeable =
        !comparable || answeringSides < 2 || this.holdsUnreadGap(entry, round, unanswered) || holdsRoleWithoutAgreement;
      if (!unseeable || round.at - entry.lastSeenAt > TOPOLOGY_DIVERGENCE_BLIND_MS) this.entries.delete(key);
      else if (entry.gapStreaks) this.entries.set(key, { ...entry, gapStreaks: this.streaksThroughHold(entry, round) });
    }

    for (const disagreement of joined) {
      const key = this.freeSlotDisputeKey(slotDisputeOwners(disagreement));
      this.entries.set(key, this.advance({ ...disagreement, key }, round.at, unanswered));
    }
  }

  tracked(): TrackedDisagreement[] {
    return [...this.entries.values()]
      .map((entry) => ({ ...entry }))
      .sort((a, b) => compareText(a.key, b.key));
  }

  restart(key: string): void {
    this.entries.delete(key);
  }

  recount(key: string, at: number): TrackedDisagreement | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    const fresh = { firstSeenAt: at, rounds: 1 };
    const gapStreaks = Object.fromEntries(
      Object.entries(entry.gapStreaks ?? {}).map(([observer, streak]) => [observer, { ...streak, ...fresh }]),
    );
    const recounted = { ...entry, ...fresh, ...(entry.gapStreaks ? { gapStreaks } : {}) };
    this.entries.set(key, recounted);
    return { ...recounted };
  }

  clear(): void {
    this.entries.clear();
  }

  private matchToEntries(disagreements: TopologyDisagreement[]): {
    seen: Map<string, TopologyDisagreement>;
    joined: TopologyDisagreement[];
  } {
    const seen = new Map<string, TopologyDisagreement>();
    const overlaps: Array<{ disagreement: TopologyDisagreement; key: string; shared: number }> = [];
    for (const disagreement of disagreements) {
      if (!disagreement.slots) {
        seen.set(disagreement.key, disagreement);
        continue;
      }
      const owners = slotDisputeOwners(disagreement);
      for (const entry of this.entries.values()) {
        if (!entry.slots || slotDisputeOwners(entry) !== owners) continue;
        const shared = countSharedSlots(entry.slots, disagreement.slots);
        if (shared > 0) overlaps.push({ disagreement, key: entry.key, shared });
      }
    }

    const matched = new Set<TopologyDisagreement>();
    overlaps.sort((a, b) => b.shared - a.shared || compareText(a.key, b.key));
    for (const { disagreement, key } of overlaps) {
      if (seen.has(key) || matched.has(disagreement)) continue;
      seen.set(key, disagreement);
      matched.add(disagreement);
    }
    return { seen, joined: disagreements.filter((entry) => entry.slots && !matched.has(entry)) };
  }

  private freeSlotDisputeKey(owners: string): string {
    let nth = 1;
    while (this.entries.has(slotDisputeKey(owners, nth))) nth += 1;
    return slotDisputeKey(owners, nth);
  }

  private advance(
    disagreement: TopologyDisagreement,
    at: number,
    unanswered: ReadonlySet<string>,
  ): TrackedDisagreement {
    const previous = this.entries.get(disagreement.key);
    if (disagreement.slots?.length) {
      const slotStreaks = this.slotStreaksAfter(previous?.slotStreaks ?? [], disagreement.slots, at);
      const [{ firstSeenAt, rounds }] = slotStreaks;
      return { ...disagreement, firstSeenAt, lastSeenAt: at, rounds, slotStreaks };
    }
    const tracked: TrackedDisagreement = {
      ...disagreement,
      firstSeenAt: previous?.firstSeenAt ?? at,
      lastSeenAt: at,
      rounds: (previous?.rounds ?? 0) + 1,
    };
    if (disagreement.kind !== 'membership') return tracked;
    return { ...tracked, gapStreaks: this.gapStreaksAfter(previous?.gapStreaks ?? {}, disagreement, at, unanswered) };
  }

  private gapStreaksAfter(
    previous: Record<string, GapStreak>,
    disagreement: TopologyDisagreement,
    at: number,
    unanswered: ReadonlySet<string>,
  ): Record<string, GapStreak> {
    const held = Object.entries(previous).filter(
      ([observer, streak]) => unanswered.has(observer) && !this.pastBlindLimit(streak, at),
    );
    const lacking = lackingObservers(disagreement).map(({ observer }): [string, GapStreak] => {
      const streak = this.pastBlindLimit(previous[observer], at) ? undefined : previous[observer];
      const rounds = (streak?.rounds ?? 0) + 1;
      return [observer, { firstSeenAt: streak?.firstSeenAt ?? at, lastAnsweredAt: at, rounds }];
    });
    return Object.fromEntries([...held, ...lacking]);
  }

  private streaksThroughHold(entry: TrackedDisagreement, round: DivergenceRound): Record<string, GapStreak> {
    const [subject] = entry.subjectIds;
    return Object.fromEntries(
      Object.entries(entry.gapStreaks ?? {}).flatMap(([observer, streak]): Array<[string, GapStreak]> => {
        const expired = this.pastBlindLimit(streak, round.at);
        const listed = round.members?.get(observer);
        if (!listed) return expired ? [] : [[observer, streak]];
        if (listed.has(subject)) return [];
        const kept = expired ? { firstSeenAt: round.at, rounds: 1 } : streak;
        return [[observer, { ...kept, lastAnsweredAt: round.at }]];
      }),
    );
  }

  private pastBlindLimit(streak: GapStreak | undefined, at: number): boolean {
    return !!streak && at - streak.lastAnsweredAt > TOPOLOGY_DIVERGENCE_BLIND_MS;
  }

  private holdsUnreadGap(entry: TrackedDisagreement, round: DivergenceRound, unanswered: ReadonlySet<string>): boolean {
    return Object.entries(entry.gapStreaks ?? {}).some(
      ([observer, streak]) =>
        unanswered.has(observer) && !round.failing?.has(observer) && !this.pastBlindLimit(streak, round.at),
    );
  }

  private slotStreaksAfter(previous: SlotStreak[], slots: number[][], at: number): SlotStreak[] {
    const lasting = previous
      .map((streak) => ({ ...streak, slots: intersectSlotRanges(streak.slots, slots), rounds: streak.rounds + 1 }))
      .filter((streak) => streak.slots.length > 0);
    const joined = subtractSlotRanges(
      slots,
      previous.flatMap((streak) => streak.slots),
    );
    return joined.length > 0 ? [...lasting, { slots: joined, firstSeenAt: at, rounds: 1 }] : lasting;
  }
}

export function confirmedDisagreements(
  tracked: TrackedDisagreement[],
  at: number,
  rule: ConfirmationRule,
): TrackedDisagreement[] {
  return tracked.flatMap((entry) => {
    const minAgeMs = rule.minAgeMs?.[entry.kind] ?? 0;
    if (entry.lastSeenAt < at || entry.rounds < rule.minRounds) return [];
    if (at - entry.firstSeenAt < minAgeMs) return [];
    if (!entry.slotStreaks) return [entry];
    const lasting = entry.slotStreaks.filter(
      (streak) => streak.rounds >= rule.minRounds && at - streak.firstSeenAt >= minAgeMs,
    );
    return [{ ...entry, slots: mergeSlotRanges(lasting.flatMap((streak) => streak.slots)) }];
  });
}

function sharedWith(entry: TopologyDisagreement, disagreement: TopologyDisagreement): number {
  if (entry.kind !== disagreement.kind) return 0;
  if (!entry.slots || !disagreement.slots) return entry.key === disagreement.key ? 1 : 0;
  if (slotDisputeOwners(entry) !== slotDisputeOwners(disagreement)) return 0;
  return countSharedSlots(entry.slots, disagreement.slots);
}

export function trackedKeyOf(
  tracked: readonly TopologyDisagreement[],
  disagreement: TopologyDisagreement,
  preferred: (key: string) => boolean = () => false,
): string | undefined {
  if (!disagreement.slots) return disagreement.key;
  const [closest] = tracked
    .map((entry) => ({ key: entry.key, shared: sharedWith(entry, disagreement) }))
    .filter((entry) => entry.shared > 0)
    .sort(
      (a, b) =>
        b.shared - a.shared || Number(preferred(b.key)) - Number(preferred(a.key)) || compareText(a.key, b.key),
    );
  return closest?.key;
}

function keepsSidesOf(
  entry: TopologyDisagreement,
  dissent: ReadonlySet<string>,
  disagreement: TopologyDisagreement,
): boolean {
  const others = new Set(entry.positions.flatMap((position) => position.observers).filter((id) => !dissent.has(id)));
  const dissenting = disagreement.positions.filter((position) => position.observers.some((id) => dissent.has(id)));
  return dissenting.length > 0 && dissenting.every((position) => !position.observers.some((id) => others.has(id)));
}

function sharedWithGroup(group: DivergenceGroup, disagreement: TopologyDisagreement): number {
  const dissent = new Set(group.dissent);
  let most = 0;
  for (const entry of group.disagreements) {
    const shared = sharedWith(entry, disagreement);
    if (shared > most && keepsSidesOf(entry, dissent, disagreement)) most = shared;
  }
  return most;
}

export interface DivergenceCandidate {
  group: DivergenceGroup;
  resolvedByHand?: boolean;
  confirmedAt?: number;
}

function comesBefore(ranks: number[], best: number[]): boolean {
  const at = ranks.findIndex((rank, index) => rank !== best[index]);
  return at < 0 || ranks[at] > best[at];
}

export function matchDivergence<T extends DivergenceCandidate>(
  raised: readonly T[],
  disagreement: TopologyDisagreement,
): T | undefined {
  let match: T | undefined;
  let best: number[] = [];
  for (const candidate of raised) {
    const shared = sharedWithGroup(candidate.group, disagreement);
    if (shared === 0) continue;
    const ranks = [candidate.resolvedByHand ? 0 : 1, shared, candidate.confirmedAt ?? 0];
    if (match && !comesBefore(ranks, best)) continue;
    match = candidate;
    best = ranks;
  }
  return match;
}

export function divergenceSignature(dissent: string[]): string {
  return `${TOPOLOGY_DIVERGENCE_SIGNATURE_PREFIX}${dissent.join(',')}`;
}

export function groupDivergences(tracked: TrackedDisagreement[]): DivergenceGroup[] {
  const members = new Map<string, { dissent: string[]; disagreements: TrackedDisagreement[] }>();
  const join = (dissent: string[], disagreement: TrackedDisagreement) => {
    const signature = divergenceSignature(dissent);
    const group = members.get(signature);
    if (group) group.disagreements.push(disagreement);
    else members.set(signature, { dissent, disagreements: [disagreement] });
  };

  const split: Array<{ disagreement: TrackedDisagreement; candidates: string[][] }> = [];
  for (const disagreement of tracked) {
    const candidates = dissentCandidates(disagreement);
    if (candidates.length === 1) join(candidates[0], disagreement);
    else if (candidates.length > 1) split.push({ disagreement, candidates });
  }
  split.sort((a, b) => compareText(a.disagreement.key, b.disagreement.key));
  for (const { disagreement, candidates } of split) {
    const settled = candidates.find((candidate) => members.has(divergenceSignature(candidate)));
    join(settled ?? candidates[0], disagreement);
  }

  return [...members.entries()]
    .map(([signature, group]) => {
      const dissent = new Set(group.dissent);
      const observers = group.disagreements.flatMap((d) => d.positions.flatMap((position) => position.observers));
      return {
        signature,
        dissent: group.dissent,
        others: sortedUnique(observers).filter((observer) => !dissent.has(observer)),
        disagreements: group.disagreements.sort((a, b) => compareText(a.key, b.key)),
      };
    })
    .sort((a, b) => compareText(a.signature, b.signature));
}

export interface OpenDivergence<G = DivergenceGroup> {
  group?: G;
  observed?: G;
  confirmedAt?: number;
  lastCountedAt: number;
  clean: number;
}

export function settleOpenDivergences<G extends { signature: string } = DivergenceGroup>(input: {
  open: Map<string, OpenDivergence<G>>;
  openSignatures: Iterable<string>;
  confirmed: G[];
  pendingSignatures: ReadonlySet<string>;
  comparable: boolean;
  at: number;
  minRounds: number;
  roleOnlySignatures?: ReadonlySet<string>;
}): Set<string> {
  const { open, at } = input;
  const signatures = new Set(input.openSignatures);
  for (const signature of signatures) {
    if (!open.has(signature)) open.set(signature, { lastCountedAt: at, clean: 0 });
  }
  for (const signature of [...open.keys()]) {
    if (!signatures.has(signature)) open.delete(signature);
  }

  const confirmed = new Map(input.confirmed.map((group) => [group.signature, group]));
  const kept = new Set<string>();
  for (const [signature, entry] of open) {
    const group = confirmed.get(signature);
    if (group) {
      open.set(signature, { group, confirmedAt: at, lastCountedAt: at, clean: 0 });
      continue;
    }
    const pending = input.pendingSignatures.has(signature);
    if (pending) entry.clean = 0;
    if (!input.comparable) {
      if (at - entry.lastCountedAt <= TOPOLOGY_DIVERGENCE_BLIND_MS) kept.add(signature);
      continue;
    }
    if (pending) {
      entry.lastCountedAt = at;
      kept.add(signature);
      continue;
    }
    const disagreements = (entry.group as Partial<DivergenceGroup> | undefined)?.disagreements;
    const roleOnly =
      (disagreements?.length ?? 0) > 0
        ? disagreements!.every((d) => d.kind === 'role')
        : Boolean(input.roleOnlySignatures?.has(signature));
    const recoveryRounds = roleOnly ? ROLE_RECOVERY_ROUNDS : input.minRounds;
    entry.clean += 1;
    if (entry.clean < recoveryRounds) kept.add(signature);
  }
  return kept;
}
