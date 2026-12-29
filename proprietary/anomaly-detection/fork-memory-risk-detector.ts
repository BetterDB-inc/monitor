/**
 * Fork-based-persistence copy-on-write (COW) memory-risk detection
 * (valkey-io/valkey#3609, the DollySave / forkless-save motivation): BGSAVE and
 * AOF rewrite fork the server; the child shares the dataset's pages copy-on-write.
 * Writes arriving DURING the save dirty those pages, so the process RSS grows
 * toward `used_memory + <bytes written while the child runs>`. Under Linux
 * memory overcommit, if that projected peak exceeds available RAM the OOM killer
 * can terminate the whole server mid-save. This is distinct from a STUCK child
 * (see detectPersistenceStall, which watches frozen progress / an elapsed
 * ceiling) — here the save may be progressing perfectly while RSS climbs toward
 * an OOM.
 *
 * Two advisories, plus an optional slow-fork note:
 *   (a) LIVE COW-OOM — while a save is in progress, project the peak RSS as
 *       `used_memory_rss + current_cow_size` (the live COW growth) and compare
 *       it against total_system_memory. WARNING >= 80%, CRITICAL >= 90%. This is
 *       the imminent-danger path.
 *   (b) PROJECTED fork-OOM — while NO save is in progress but write pressure is
 *       high, estimate the NEXT save's peak as `used_memory_rss +
 *       max(rdb_last_cow_size, aof_last_cow_size)` (the last save's COW is a good
 *       estimator of the next, and either an RDB save or an AOF rewrite may fork
 *       next, so an AOF-only deployment is covered too). WARNING only, and only
 *       when there is a real basis (a positive last COW and total_system_memory
 *       known).
 *
 * The evaluator is re-entrant on an external per-connection state object (the
 * anomaly service holds one per connection) and follows the client-saturation /
 * COB hysteresis contract: it returns a finding only when the risk level
 * ESCALATES above the last ACKNOWLEDGED level, keeps returning that finding
 * until the caller acknowledges a successful emit (so a failed emit retries next
 * poll), and re-arms — dropping the acknowledged level — once the risk has stayed
 * lower for FORK_REARM_MS. Not at once: the live path reads nothing between two
 * saves and the projected one nothing when the write rate dips for a poll, so a
 * node that stays at risk would raise the same alert again and again. An alert
 * the user resolves no longer stands for the risk, so then the next lower read
 * re-arms it.
 * vm.overcommit_memory is not exposed by INFO, so the advisory always flags it
 * as a host-side thing to verify rather than asserting it is misconfigured.
 *
 * Both paths divide by the node's memory limit when one is known (the
 * connection's setting, or the platform's): in a container total_system_memory
 * is the host's RAM, far above the cgroup limit the kernel kills at. Without a
 * known limit, or with one at or above total_system_memory, they divide by
 * total_system_memory. The projected peak is the same either way; every
 * finding names the basis it was judged against.
 */
import {
  KnownMemoryLimit,
  MemoryLimitBasis,
  effectiveMemoryLimit,
  memoryLimitBasisText,
} from '@app/connections/memory-limit';

/** Projected-peak fraction of total system memory at which the LIVE path warns. */
export const FORK_OOM_WARN_FRACTION = 0.8;
/** Projected-peak fraction at which the LIVE path escalates to critical. */
export const FORK_OOM_CRIT_FRACTION = 0.9;
/** latest_fork_usec above this (0.5s) is a slow fork worth noting (large dataset / THP). */
export const SLOW_FORK_USEC = 500_000;
/**
 * Write-pressure gate for the PROJECTED (idle) path — the next save is only
 * "likely to be triggered soon under load" under a genuine CURRENT write rate.
 * Keyed on the per-poll RATE of rdb_changes_since_last_save (writes/sec, derived
 * by the caller from the counter delta), for two reasons: reads never increment
 * that counter (so ops/sec, which includes reads, would false-fire on a
 * read-heavy instance), and a rate CLEARS when writes stop — the raw cumulative
 * counter only resets on an RDB save, so on an AOF-only (or save-disabled)
 * deployment it grows for the process lifetime and would pin the warning on a
 * stale signal forever.
 */
export const FORK_PROJECT_WRITE_RATE_PER_SEC = 1_000;

/** How long the risk has to stay below the alerted severity before it can alert at that severity again. */
export const FORK_REARM_MS = 30 * 60_000;

export type ForkRiskLevel = 'none' | 'warning' | 'critical';
export type ForkRiskKind = 'live-cow-oom' | 'projected-fork-oom';

export interface ForkMemoryInput {
  bgsaveInProgress: boolean;
  aofRewriteInProgress: boolean;
  currentCowSize: number | null;
  rdbLastCowSize: number | null;
  aofLastCowSize: number | null;
  latestForkUsec: number | null;
  usedMemory: number;
  usedMemoryRss: number | null;
  totalSystemMemory: number | null;
  /** The node's memory limit when one is known ahead of total_system_memory. */
  memoryLimit?: KnownMemoryLimit | null;
  /** Current write rate (writes/sec) from the per-poll delta of rdb_changes_since_last_save. */
  writeRatePerSec: number | null;
  timestamp: number;
}

export interface ForkMemoryState {
  ackedLevel: ForkRiskLevel;
  /** Kind of the acknowledged finding, so a live risk isn't masked by a projected one. */
  ackedKind: ForkRiskKind;
  /** The level as last read. The acknowledged one outlives it by up to FORK_REARM_MS. */
  level: ForkRiskLevel;
  /** Since when the risk reads below the acknowledged severity, and the highest it read since. */
  below: { since: number; level: ForkRiskLevel; kind: ForkRiskKind } | null;
  /** The event raised for the acknowledged level. */
  eventId: string | null;
  /** That event was resolved by the user: the next lower read re-arms without the wait. */
  resolvedByUser: boolean;
}

export interface ForkMemoryFinding {
  level: 'warning' | 'critical';
  kind: ForkRiskKind;
  projectedFraction: number;
  /** The memory the peak was judged against, and where that figure came from. */
  limitBytes: number;
  basis: MemoryLimitBasis;
  message: string;
  timestamp: number;
}

/**
 * Combined severity, so hysteresis compares BOTH the level and the kind. The
 * live-cow-oom (imminent, save-in-progress) path outranks a speculative
 * projected-fork-oom at the SAME level — otherwise a projected WARNING that was
 * already acknowledged would suppress the live WARNING once a save actually
 * starts, hiding the imminent-danger alert unless it reached CRITICAL.
 */
function severityScore(level: ForkRiskLevel, kind: ForkRiskKind): number {
  if (level === 'none') return 0;
  const levelPart = level === 'critical' ? 2 : 1;
  const kindPart = kind === 'live-cow-oom' ? 1 : 0;
  return levelPart * 10 + kindPart;
}

export function forkAlertScore(state: ForkMemoryState): number {
  return severityScore(state.ackedLevel, state.ackedKind);
}

export function createForkMemoryState(): ForkMemoryState {
  return {
    ackedLevel: 'none',
    ackedKind: 'projected-fork-oom',
    level: 'none',
    below: null,
    eventId: null,
    resolvedByUser: false,
  };
}

/** The state of a node whose finding was raised before a restart. */
export function restoredForkMemoryState(
  level: ForkMemoryFinding['level'],
  kind: ForkRiskKind,
  eventId: string,
): ForkMemoryState {
  return {
    ackedLevel: level,
    ackedKind: kind,
    level,
    below: null,
    eventId,
    resolvedByUser: false,
  };
}

function formatBytes(bytes: number): string {
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) {
    return `${gb.toFixed(1)}GB`;
  }
  const mb = bytes / (1024 * 1024);
  return `${Math.round(mb)}MB`;
}

const OVERCOMMIT_REMEDY =
  'Ensure vm.overcommit_memory=1 (not readable from INFO — verify on the host) and enough RAM ' +
  'headroom, reduce the write burst during saves, or consider a replica-offloaded / forkless save.';

// Under a memory limit the kernel kills at the limit whatever vm.overcommit_memory says. The
// limit to raise is the container's own, not the figure the connection was given.
const LIMIT_REMEDY =
  "Raise the container's or pod's memory limit, or lower maxmemory, so a fork has room, reduce " +
  'the write burst during saves, or consider a replica-offloaded / forkless save.';

function remedy(basis: MemoryLimitBasis): string {
  return basis === 'host' ? OVERCOMMIT_REMEDY : LIMIT_REMEDY;
}

// What the peak would run past, as the sentence names it.
function ceiling(basis: MemoryLimitBasis): string {
  return basis === 'host' ? 'available RAM' : 'the limit';
}

/**
 * The setting an event's value to raise is named after: the host's RAM, or the
 * limit of the container the node runs in, which is not the field in BetterDB
 * and not maxmemory. No sequence rule's recommendation names either, so an
 * incident match does not list the value under text that does not mention it.
 */
export function forkLimitSetting(basis: MemoryLimitBasis): string {
  return basis === 'host' ? 'total_system_memory' : 'container_memory_limit';
}

function saveLabel(input: ForkMemoryInput): string {
  if (input.bgsaveInProgress && input.aofRewriteInProgress) {
    return 'BGSAVE + AOF rewrite';
  }
  if (input.aofRewriteInProgress) {
    return 'AOF rewrite';
  }
  return 'BGSAVE';
}

function slowForkNote(latestForkUsec: number | null): string {
  if (latestForkUsec !== null && latestForkUsec > SLOW_FORK_USEC) {
    return (
      ` The last fork itself took ${(latestForkUsec / 1_000_000).toFixed(2)}s ` +
      `(latest_fork_usec) — a slow fork points to a large dataset or transparent huge pages (THP), ` +
      `which also stalls the main thread during the fork.`
    );
  }
  return '';
}

interface Assessment {
  level: ForkRiskLevel;
  kind: ForkRiskKind;
  projectedFraction: number;
  limitBytes: number;
  basis: MemoryLimitBasis;
  message: string;
}

const NONE_LIVE: Assessment = {
  level: 'none',
  kind: 'live-cow-oom',
  projectedFraction: 0,
  limitBytes: 0,
  basis: 'host',
  message: '',
};
const NONE_PROJECTED: Assessment = {
  level: 'none',
  kind: 'projected-fork-oom',
  projectedFraction: 0,
  limitBytes: 0,
  basis: 'host',
  message: '',
};

function assess(input: ForkMemoryInput): Assessment {
  const saveInProgress = input.bgsaveInProgress || input.aofRewriteInProgress;

  // The node's memory limit, or total_system_memory without one, is the
  // denominator for both paths — with neither the OOM risk simply cannot be
  // assessed (INFO memory can report 0/absent).
  const limit = effectiveMemoryLimit(input.memoryLimit ?? null, input.totalSystemMemory);
  const systemMemoryKnown = limit !== null;
  const systemMemory = limit?.bytes;
  const basis = limit?.basis ?? 'host';
  const against = memoryLimitBasisText(basis);

  if (saveInProgress) {
    if (!systemMemoryKnown) {
      return NONE_LIVE;
    }
    // used_memory_rss already reflects the COW growth so far; add current_cow_size
    // as the live head-room the child is still eating. Fall back to used_memory
    // when RSS is unavailable.
    const rss = input.usedMemoryRss ?? input.usedMemory;
    const cow = input.currentCowSize ?? 0;
    const projectedPeak = rss + cow;
    const fraction = projectedPeak / (systemMemory as number);
    const level: ForkRiskLevel =
      fraction >= FORK_OOM_CRIT_FRACTION
        ? 'critical'
        : fraction >= FORK_OOM_WARN_FRACTION
          ? 'warning'
          : 'none';
    if (level === 'none') {
      return NONE_LIVE;
    }
    const pct = (fraction * 100).toFixed(1);
    const message =
      `${saveLabel(input)} in progress: projected peak RSS ~${formatBytes(projectedPeak)} ` +
      `(current RSS ${formatBytes(rss)} + COW ${formatBytes(cow)}) is ${pct}% of ${against} ` +
      `(${formatBytes(systemMemory as number)}). Copy-on-write amplification from writes ` +
      `during the save can push RSS past ${ceiling(basis)} and let the OOM killer terminate the ` +
      `server mid-save (valkey#3609). ${remedy(basis)}${slowForkNote(input.latestForkUsec)}`;
    return {
      level,
      kind: 'live-cow-oom',
      projectedFraction: fraction,
      limitBytes: systemMemory as number,
      basis,
      message,
    };
  }

  // No save running — project the NEXT fork from the last save's COW footprint.
  // Only meaningful with a real basis and under genuine write pressure.
  if (!systemMemoryKnown) {
    return NONE_PROJECTED;
  }
  // Either persistence type may fork next, so estimate from the larger of the
  // two last-save COW footprints — this keeps an AOF-only deployment (no RDB
  // COW history) covered.
  const lastCow = Math.max(input.rdbLastCowSize ?? 0, input.aofLastCowSize ?? 0);
  if (lastCow <= 0) {
    return NONE_PROJECTED;
  }
  // Current write rate (writes/sec). Reads never increment the source counter,
  // and unlike the raw cumulative counter this falls back to ~0 when writes stop
  // — so the warning re-arms on a now-idle server instead of staying pinned.
  const highWrite =
    input.writeRatePerSec !== null && input.writeRatePerSec >= FORK_PROJECT_WRITE_RATE_PER_SEC;
  if (!highWrite) {
    return NONE_PROJECTED;
  }
  const rss = input.usedMemoryRss ?? input.usedMemory;
  const projectedPeak = rss + lastCow;
  const fraction = projectedPeak / (systemMemory as number);
  if (fraction < FORK_OOM_WARN_FRACTION) {
    return NONE_PROJECTED;
  }
  const pct = (fraction * 100).toFixed(1);
  const pressureText = `write rate ~${Math.round(input.writeRatePerSec as number).toLocaleString()} writes/s`;
  const message =
    `No save in progress but write pressure is high (${pressureText}): the next BGSAVE / AOF ` +
    `rewrite fork is projected to reach ~${formatBytes(projectedPeak)} RSS (current RSS ` +
    `${formatBytes(rss)} + last-save COW ${formatBytes(lastCow)}) = ${pct}% of ${against} ` +
    `(${formatBytes(systemMemory as number)}), past safe headroom — risks a copy-on-write ` +
    `OOM kill when a save is next triggered (valkey#3609). ${remedy(basis)}` +
    `${slowForkNote(input.latestForkUsec)}`;
  // PROJECTED path is a heads-up: WARNING only, never critical.
  return {
    level: 'warning',
    kind: 'projected-fork-oom',
    projectedFraction: fraction,
    limitBytes: systemMemory as number,
    basis,
    message,
  };
}

/**
 * A lower combined severity — whether a level drop OR a live->projected kind drop
 * at the same level — lowers the acknowledged one once it has lasted FORK_REARM_MS,
 * to the highest read in that time, so a later rise escalates and alerts again.
 * With the alert resolved by the user it does so at the first lower read, or at
 * once when the risk reads lower already.
 */
function rearmAfterLastingDrop(state: ForkMemoryState, now: Assessment, timestamp: number): void {
  const score = severityScore(now.level, now.kind);
  if (state.resolvedByUser) {
    const { below } = state;
    const lower = below !== null && severityScore(below.level, below.kind) < score ? below : now;
    if (
      severityScore(lower.level, lower.kind) >= severityScore(state.ackedLevel, state.ackedKind)
    ) {
      return;
    }
    state.ackedLevel = lower.level;
    state.ackedKind = lower.kind;
    state.below = null;
    // At a lower risk no event stands for that one either, so the next lower read counts too.
    state.resolvedByUser = state.ackedLevel !== 'none';
    return;
  }
  if (score >= severityScore(state.ackedLevel, state.ackedKind)) {
    state.below = null;
    return;
  }
  const below = state.below;
  if (below === null) {
    state.below = { since: timestamp, level: now.level, kind: now.kind };
    return;
  }
  if (score > severityScore(below.level, below.kind)) {
    below.level = now.level;
    below.kind = now.kind;
  }
  if (timestamp - below.since < FORK_REARM_MS) return;
  state.ackedLevel = below.level;
  state.ackedKind = below.kind;
  state.below =
    score < severityScore(below.level, below.kind)
      ? { since: timestamp, level: now.level, kind: now.kind }
      : null;
}

/**
 * Evaluates one poll's INFO snapshot against the connection's hysteresis state
 * and returns a finding to emit, or null. Mutates `state` to keep the level read
 * and to RE-ARM after a lasting drop; the acknowledged level is advanced by `acknowledgeForkMemoryFinding`
 * after a successful emit, so an un-acknowledged (failed) emit is re-returned on
 * the next poll.
 */
export function evaluateForkMemoryRisk(
  state: ForkMemoryState,
  input: ForkMemoryInput,
): ForkMemoryFinding | null {
  const assessment = assess(input);
  const currentScore = severityScore(assessment.level, assessment.kind);

  state.level = assessment.level;
  rearmAfterLastingDrop(state, assessment, input.timestamp);

  const escalated = currentScore > severityScore(state.ackedLevel, state.ackedKind);
  if (!escalated) {
    return null;
  }

  return {
    level: assessment.level === 'critical' ? 'critical' : 'warning',
    kind: assessment.kind,
    projectedFraction: assessment.projectedFraction,
    limitBytes: assessment.limitBytes,
    basis: assessment.basis,
    message: assessment.message,
    timestamp: input.timestamp,
  };
}

/**
 * Advances the acknowledged level after a finding was successfully emitted, so
 * the same level does not re-alert every poll while the condition persists.
 */
export function acknowledgeForkMemoryFinding(
  state: ForkMemoryState,
  finding: ForkMemoryFinding,
  eventId: string | null = null,
): void {
  state.ackedLevel = finding.level;
  state.ackedKind = finding.kind;
  state.below = null;
  state.eventId = eventId;
  state.resolvedByUser = false;
}

export function noteForkEventResolved(state: ForkMemoryState, eventId: string): void {
  if (state.eventId === eventId) state.resolvedByUser = true;
}

export function forkMemoryRearm(state: ForkMemoryState): () => void {
  const { ackedLevel: previousLevel, ackedKind: previousKind, eventId } = state;
  return () => {
    if (
      severityScore(previousLevel, previousKind) < severityScore(state.ackedLevel, state.ackedKind)
    ) {
      state.ackedLevel = previousLevel;
      state.ackedKind = previousKind;
      state.eventId = eventId;
      // The earlier event can be lost or resolved by now: the next lower read re-arms, at the
      // cost of one more alert when it is still open.
      state.resolvedByUser = true;
    }
  };
}
