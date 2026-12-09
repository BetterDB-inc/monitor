import {
  PLACEMENT_NODE_CPU_KEEP_MS,
  placementVerdictOf,
  type PlacementAction,
  type PlacementRedirectNode,
} from '@betterdb/shared';
import { median } from '../latency-regression/regression-detector';
import { PLACEMENT_VERIFY_MIN_READS, PLACEMENT_VERIFY_MIN_SHARE } from './placement-verifier';

/** Redirects per second above the node's own rate before the move that count as clients not following it. Same floor as the error reply detector. */
export const PLACEMENT_REDIRECT_MIN_PER_SEC = 20;
/** ...and the share of the node's requests they must be. */
export const PLACEMENT_REDIRECT_MIN_SHARE = 0.01;
/** The last third of the window must keep at least this share of the first third: a falling rate is clients catching up. */
export const PLACEMENT_REDIRECT_DECAY = 0.5;
/** How long a move with clients that did not follow it holds Auto. */
export const PLACEMENT_STALE_CLIENTS_MS = 24 * 60 * 60_000;

export interface RedirectRead {
  at: number;
  movedByNode: Record<string, number>;
  commandsByNode: Record<string, number>;
  atByNode: Record<string, number>;
}

export interface RedirectSample {
  at: number;
  /** When the interval each node's rates are averaged over started; it ends at the read. */
  fromByNode: Record<string, number>;
  movedPerSecond: Record<string, number>;
  commandsPerSecond: Record<string, number>;
}

export interface StaleClients {
  actionId: string;
  verifiedAt: number;
  rows: PlacementRedirectNode[];
}

const perSecond = (from: { at: number; n: number }, to: { at: number; n: number }) => {
  const ms = to.at - from.at;
  const delta = to.n - from.n;
  return ms <= 0 || delta < 0 ? null : (delta * 1000) / ms;
};

/** Cumulative MOVED and command counters per primary, kept as long as node CPU. */
export class NodeRedirectHistory {
  private reads: RedirectRead[] = [];

  add(read: RedirectRead): void {
    const last = this.reads.at(-1);
    if (last && read.at <= last.at) return;
    this.reads.push({
      at: read.at,
      movedByNode: { ...read.movedByNode },
      commandsByNode: { ...read.commandsByNode },
      atByNode: { ...read.atByNode },
    });
    const keepFrom = read.at - PLACEMENT_NODE_CPU_KEEP_MS;
    const stale = this.reads.findIndex((each) => each.at >= keepFrom);
    if (stale > 0) this.reads.splice(0, stale);
  }

  /**
   * MOVED per second per node over [from, to]; an interval where a counter went back (restart,
   * CONFIG RESETSTAT) is skipped. A node is left out unless its measured intervals cover at least
   * half the window, with at least 3 reads, and one of them ends in the last third: two early reads
   * of a node that was then unreadable are no rate for the whole window. A node left out has no
   * rate from before the move, so its row is kept but never sustained.
   */
  rate(fromMs: number, toMs: number): Record<string, number> {
    const within = this.reads.filter((read) => read.at >= fromMs && read.at <= toMs);
    const rates: Record<string, number> = {};
    const nodes = new Set(within.flatMap((read) => Object.keys(read.movedByNode)));
    for (const node of nodes) {
      const reads = within.filter((read) => node in read.movedByNode);
      let count = 0;
      let ms = 0;
      let counted = 0;
      let lastAt = -Infinity;
      for (let i = 1; i < reads.length; i += 1) {
        const a = {
          at: reads[i - 1].atByNode[node] ?? reads[i - 1].at,
          n: reads[i - 1].movedByNode[node],
        };
        const b = { at: reads[i].atByNode[node] ?? reads[i].at, n: reads[i].movedByNode[node] };
        if (b.n < a.n || b.at <= a.at) continue;
        count += b.n - a.n;
        ms += b.at - a.at;
        counted += 1;
        lastAt = b.at;
      }
      const span = toMs - fromMs;
      const covered =
        ms >= PLACEMENT_VERIFY_MIN_SHARE * span &&
        counted + 1 >= PLACEMENT_VERIFY_MIN_READS &&
        lastAt >= toMs - span / 3;
      if (ms > 0 && covered) rates[node] = (count * 1000) / ms;
    }
    return rates;
  }

  samples(fromMs: number, toMs: number): RedirectSample[] {
    const previous = new Map<string, { at: number; moved: number; commands: number }>();
    const samples: RedirectSample[] = [];
    for (const read of this.reads.filter((each) => each.at >= fromMs && each.at <= toMs)) {
      const fromByNode: Record<string, number> = {};
      const movedPerSecond: Record<string, number> = {};
      const commandsPerSecond: Record<string, number> = {};
      for (const [node, moved] of Object.entries(read.movedByNode)) {
        const commands = read.commandsByNode[node];
        if (commands === undefined) continue;
        const at = read.atByNode[node] ?? read.at;
        const before = previous.get(node);
        if (before) {
          const m = perSecond({ at: before.at, n: before.moved }, { at, n: moved });
          const c = perSecond({ at: before.at, n: before.commands }, { at, n: commands });
          if (m !== null && c !== null) {
            fromByNode[node] = before.at;
            movedPerSecond[node] = m;
            commandsPerSecond[node] = c;
          }
        }
        previous.set(node, { at, moved, commands });
      }
      if (Object.keys(movedPerSecond).length > 0) {
        samples.push({ at: read.at, fromByNode, movedPerSecond, commandsPerSecond });
      }
    }
    return samples;
  }
}

export function redirectsBeforeOf(loadBefore: unknown): Record<string, number> {
  const stored = (loadBefore as { redirects?: unknown } | null)?.redirects;
  if (typeof stored !== 'object' || stored === null) return {};
  return Object.fromEntries(
    Object.entries(stored).filter(
      (entry): entry is [string, number] =>
        typeof entry[1] === 'number' && Number.isFinite(entry[1]),
    ),
  );
}

export function judgeRedirects(input: {
  /** Nodes that gave up slots: the source of every finished step. */
  sources: readonly string[];
  before: Record<string, number>;
  samples: readonly RedirectSample[];
  window: { from: number; to: number };
}): PlacementRedirectNode[] | null {
  const { from, to } = input.window;
  const span = to - from;
  const third = span / 3;
  const rows: PlacementRedirectNode[] = [];
  for (const nodeId of input.sources) {
    const reads = input.samples.filter((sample) => nodeId in sample.movedPerSecond);
    if (reads.length < PLACEMENT_VERIFY_MIN_READS) continue;
    const ats = reads.map((sample) => sample.at);
    const covered = Math.min(to, Math.max(...ats)) - Math.max(from, Math.min(...ats));
    if (covered < PLACEMENT_VERIFY_MIN_SHARE * span) continue;
    const before = nodeId in input.before ? input.before[nodeId] : null;
    const excess = (sample: RedirectSample) =>
      Math.max(0, sample.movedPerSecond[nodeId] - (before ?? 0));
    const movedPerSecond = median(reads.map(excess));
    // Only intervals inside each third: a node is read a little before its batch, and an interval can
    // span a gap in the reads, so one that starts earlier averages in redirects from before the third.
    const head = reads
      .filter((sample) => sample.fromByNode[nodeId] >= from && sample.at < from + third)
      .map(excess);
    const tail = reads.filter((sample) => sample.fromByNode[nodeId] >= to - third).map(excess);
    const firstThirdPerSecond = head.length > 0 ? median(head) : null;
    const lastThirdPerSecond = tail.length > 0 ? median(tail) : null;
    const commandsPerSecond = median(reads.map((sample) => sample.commandsPerSecond[nodeId] ?? 0));
    const total = movedPerSecond + (before ?? 0) + commandsPerSecond;
    const shareOfRequests = total > 0 ? movedPerSecond / total : 0;
    rows.push({
      nodeId,
      movedPerSecond,
      beforePerSecond: before,
      commandsPerSecond,
      shareOfRequests,
      lastThirdPerSecond,
      // Without a rate from before the move, redirects the node always answered cannot be told
      // from new ones; without reads at both ends of the window, neither can a falling rate.
      sustained:
        before !== null &&
        firstThirdPerSecond !== null &&
        lastThirdPerSecond !== null &&
        movedPerSecond >= PLACEMENT_REDIRECT_MIN_PER_SEC &&
        lastThirdPerSecond >= PLACEMENT_REDIRECT_MIN_PER_SEC &&
        shareOfRequests >= PLACEMENT_REDIRECT_MIN_SHARE &&
        lastThirdPerSecond >= PLACEMENT_REDIRECT_DECAY * firstThirdPerSecond,
    });
  }
  return rows.length > 0 ? rows : null;
}

/** The newest action verified in the last 24 h whose clients did not follow it. */
export function staleClientsOf(
  actions: readonly PlacementAction[],
  now: number,
): StaleClients | null {
  let newest: StaleClients | null = null;
  for (const action of actions) {
    const rows = placementVerdictOf(action)?.redirects?.filter((row) => row.sustained) ?? [];
    if (rows.length === 0 || action.verifiedAt === null) continue;
    if (now - action.verifiedAt >= PLACEMENT_STALE_CLIENTS_MS) continue;
    if (!newest || action.verifiedAt > newest.verifiedAt) {
      newest = { actionId: action.id, verifiedAt: action.verifiedAt, rows };
    }
  }
  return newest;
}

/**
 * `errorstat_MOVED:count=12` from an InfoParser section. Valkey prints `# Errorstats` only with the
 * errors it has seen, so when the `stats` section of the same reply was read, a missing line means
 * the node has answered no MOVED since its last reset: 0.
 */
export function movedCountOf(
  errorstats: Record<string, string> | undefined,
  statsRead: boolean,
): number | null {
  const line = errorstats?.errorstat_MOVED;
  if (line === undefined) return statsRead ? 0 : null;
  const count = Number(/(?:^|,)count=(\d+)/.exec(line)?.[1]);
  return Number.isFinite(count) ? count : null;
}
