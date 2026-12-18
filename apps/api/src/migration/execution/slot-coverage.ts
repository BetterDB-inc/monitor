import { MetricsParser } from '../../database/parsers/metrics.parser';
import { parseNodeAddress } from '../function-presence';

export const SLOT_COUNT = 16_384;

export interface SourceNodeAddress {
  host: string;
  port: number;
  hostname?: string;
}

/**
 * Replies a node gives for a key whose slot it does not serve, or not completely:
 * the slot moved, its keys are moving now, or the shard failed over. The key still
 * exists somewhere in the cluster.
 */
const NOT_SERVED_HERE = /^(MOVED|ASK|TRYAGAIN|CLUSTERDOWN)\b/;

export function notServedHere(message: string | undefined): boolean {
  return message !== undefined && NOT_SERVED_HERE.test(message);
}

/**
 * The slots a node serves completely, by its own `CLUSTER NODES` line. A replica
 * serves none. A slot it is migrating out key by key is left out: some of its keys
 * are already on the other node, where this node's SCAN cannot see them.
 */
export function ownServedSlots(nodesRaw: string): Set<number> {
  const own = MetricsParser.parseClusterNodes(nodesRaw).find((node) =>
    node.flags.includes('myself'),
  );
  const served = new Set<number>();
  if (!own?.flags.includes('master')) return served;
  for (const [from, to] of own.slots) {
    for (let slot = from; slot <= to; slot++) served.add(slot);
  }
  for (const { slot } of own.migratingSlots ?? []) served.delete(slot);
  return served;
}

/** The node that serves each slot in one node's view; a slot no live primary owns is absent. */
export function slotOwners(nodesRaw: string): Map<number, SourceNodeAddress> {
  const owners = new Map<number, SourceNodeAddress>();
  for (const node of MetricsParser.parseClusterNodes(nodesRaw)) {
    // Exact flags, as in parseClusterMasters: a `fail?` primary is only suspected and still serves.
    if (!node.flags.includes('master')) continue;
    if (node.flags.includes('fail') || node.flags.includes('noaddr')) continue;
    const { host, port } = parseNodeAddress(node.address);
    if (!host || Number.isNaN(port)) continue;
    const owner: SourceNodeAddress = node.hostname
      ? { host, port, hostname: node.hostname }
      : { host, port };
    for (const [from, to] of node.slots) {
      for (let slot = from; slot <= to; slot++) owners.set(slot, owner);
    }
  }
  return owners;
}

/**
 * Every slot a primary is assigned in one node's view, a failed primary's too. These are
 * the slots a copy owes: one whose owner fails without a replica must end as unread.
 */
export function assignedSlots(nodesRaw: string): Set<number> {
  const assigned = new Set<number>();
  for (const node of MetricsParser.parseClusterNodes(nodesRaw)) {
    if (!node.flags.includes('master')) continue;
    for (const [from, to] of node.slots) {
      for (let slot = from; slot <= to; slot++) assigned.add(slot);
    }
  }
  return assigned;
}

/** The address of every node in one node's view, replicas included, to read the topology from. */
export function nodeAddresses(nodesRaw: string): SourceNodeAddress[] {
  const addresses: SourceNodeAddress[] = [];
  for (const node of MetricsParser.parseClusterNodes(nodesRaw)) {
    if (node.flags.includes('noaddr')) continue;
    const { host, port } = parseNodeAddress(node.address);
    if (!host || Number.isNaN(port)) continue;
    addresses.push(node.hostname ? { host, port, hostname: node.hostname } : { host, port });
  }
  return addresses;
}

/**
 * Which slots a per-node SCAN of a cluster has really covered.
 *
 * SCAN returns every key that is on the node for the whole iteration. So a slot is
 * covered once one node has served it at every look from before its SCAN started
 * until after it ended. A slot that moved, or whose shard failed over, meanwhile has
 * no such node, and its keys may have been on neither node when that node was read.
 */
export class SlotCoverage {
  private readonly covered = new Set<number>();
  private readonly scanning = new Map<string, Set<number>>();

  begin(node: string, served: ReadonlySet<number>): void {
    this.scanning.set(node, new Set(served));
  }

  /** Keeps only the slots the node still serves, and returns how many are left. */
  observe(node: string, served: ReadonlySet<number>): number {
    const held = this.scanning.get(node);
    if (!held) return 0;
    for (const slot of held) if (!served.has(slot)) held.delete(slot);
    return held.size;
  }

  /** The node answered that it does not serve this slot. */
  lose(node: string, slot: number): void {
    this.scanning.get(node)?.delete(slot);
  }

  /**
   * The SCAN ran to its end; what the node served throughout is covered. Returns the
   * slots no earlier SCAN had covered: this one's keys count only for those.
   */
  finish(node: string, served: ReadonlySet<number>): Set<number> {
    this.observe(node, served);
    const added = new Set<number>();
    for (const slot of this.scanning.get(node) ?? []) {
      if (this.covered.has(slot)) continue;
      this.covered.add(slot);
      added.add(slot);
    }
    this.scanning.delete(node);
    return added;
  }

  /** The SCAN did not end, so it covered nothing. */
  abandon(node: string): void {
    this.scanning.delete(node);
  }

  isCovered(slot: number): boolean {
    return this.covered.has(slot);
  }

  uncovered(slots: Iterable<number>): Set<number> {
    const missing = new Set<number>();
    for (const slot of slots) if (!this.covered.has(slot)) missing.add(slot);
    return missing;
  }
}

/**
 * What one SCAN counted per slot. When the SCAN ends, the counts of the slots it did not
 * newly cover are taken back out of the totals: those slots are counted by the SCAN that
 * covered them first, or by the one that reads them again.
 */
export class SlotTally {
  private readonly processed = new Uint32Array(SLOT_COUNT);
  private readonly transferred = new Uint32Array(SLOT_COUNT);
  private readonly skipped = new Uint32Array(SLOT_COUNT);

  add(slot: number, outcome: 'transferred' | 'skipped' | 'gone'): void {
    this.processed[slot] += 1;
    if (outcome !== 'gone') this[outcome][slot] += 1;
  }

  /** What was counted for every slot but `kept`. */
  except(kept: ReadonlySet<number>): { processed: number; transferred: number; skipped: number } {
    const taken = { processed: 0, transferred: 0, skipped: 0 };
    for (let slot = 0; slot < SLOT_COUNT; slot++) {
      if (kept.has(slot)) continue;
      taken.processed += this.processed[slot];
      taken.transferred += this.transferred[slot];
      taken.skipped += this.skipped[slot];
    }
    return taken;
  }
}

const SHOWN_RANGES = 8;

export function slotRangesText(slots: Iterable<number>): string {
  const ranges: Array<[number, number]> = [];
  for (const slot of [...slots].sort((a, b) => a - b)) {
    const last = ranges[ranges.length - 1];
    if (last && slot === last[1] + 1) last[1] = slot;
    else ranges.push([slot, slot]);
  }
  const shown = ranges
    .slice(0, SHOWN_RANGES)
    .map(([from, to]) => (from === to ? String(from) : `${from}-${to}`));
  const more = ranges.length - shown.length;
  return more > 0 ? `${shown.join(', ')} and ${more} more` : shown.join(', ');
}
