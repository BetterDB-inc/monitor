import {
  SCALE_CLEAR_AFTER_MS,
  SCALE_IN_SAFETY_BLOCKERS,
  SCALE_TARGET_HISTORY_MAX,
  type ScaleInBlocker,
  type ScaleRule,
  type ScaleTargetChange,
  type ScaleActedOnVerdict,
  type ScaleDirection,
  type ScaleEvaluation,
  type ScaleEvidence,
  type ScaleRecommendation,
  type ScaleSnoozeDays,
} from '@betterdb/shared';
import { SCALE_MIN_COVERAGE } from './scale-evaluator';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
// The after window starts once the shard count has been stable for an hour.
export const SCALE_SETTLE_MS = HOUR_MS;
// Two measured minutes further apart than this have unmeasured time between them,
// which does not count toward the clear clock. Ticks run once a minute, so only
// consecutive ticks are credited.
export const QUIET_GAP_MS = 90_000;
// An acted-on recommendation whose after window never comes is judged inconclusive.
export const SCALE_JUDGE_DEADLINE_MS = 7 * DAY_MS;

export type ScaleLifetimeEvent =
  | { kind: 'opened'; record: ScaleRecommendation }
  | { kind: 'target_raised'; record: ScaleRecommendation; from: number }
  // A scale-in recommendation that is no longer safe clears at once, with its own reason.
  | { kind: 'cleared'; record: ScaleRecommendation; reason?: 'conditions_changed' }
  | { kind: 'acted_on'; record: ScaleRecommendation };

export interface ScaleLifetimeStep {
  // A new record to insert.
  created: ScaleRecommendation | null;
  // The open record after this step, to write back when it changed.
  updated: ScaleRecommendation | null;
  // Webhooks to send. A snoozed recommendation sends nothing.
  events: ScaleLifetimeEvent[];
}

export interface ScaleLifetimeInput {
  now: number;
  evaluation: ScaleEvaluation;
  open: ScaleRecommendation | null;
  // A recommendation acted on is still being judged: no new one opens until its after
  // window is read, because the window still holds the load from before the change.
  hold: boolean;
  newId: () => string;
  // The direction a new record opens in; an open record keeps its own. Out by default.
  direction?: ScaleDirection;
}

// What one direction of an evaluation says: out reads the state, in the scale-in read.
interface DirectionRead {
  recommended: boolean;
  target: number;
  uncappedTarget: number;
  rules: ScaleRule[];
  // A measured minute that restarts the clear clock even when not recommended.
  minuteHolds: boolean;
}

function readOf(evaluation: ScaleEvaluation, direction: ScaleDirection): DirectionRead {
  if (direction === 'in') {
    const target = evaluation.scaleIn?.targetShards ?? evaluation.currentShards;
    return {
      recommended: evaluation.scaleIn?.recommended === true,
      target,
      uncappedTarget: target,
      // Scale in holds on CPU and on memory together.
      rules: ['cpu', 'memory'],
      // A minute that is not recommended is one in which the scale-in condition does not
      // hold, so it counts toward the clear.
      minuteHolds: false,
    };
  }
  const target = evaluation.targetShards ?? evaluation.currentShards;
  // In rebalance first and key level the load is not one more shards would fix, so a
  // minute over the line counts as quiet.
  const quietState = evaluation.state === 'rebalance_first' || evaluation.state === 'key_level';
  return {
    recommended: evaluation.state === 'recommended',
    target,
    uncappedTarget: evaluation.uncappedTarget ?? target,
    rules: evaluation.rules,
    minuteHolds: evaluation.latestMinuteOver && !quietState,
  };
}

// A target further from the current count: more shards out, fewer in.
const further = (direction: ScaleDirection, target: number, than: number): boolean =>
  direction === 'in' ? target < than : target > than;

function evidenceOf(evaluation: ScaleEvaluation): ScaleEvidence {
  return {
    cpu: evaluation.cpu,
    memory: evaluation.memory,
    notes: evaluation.notes,
    projection: evaluation.projection,
    primaries: evaluation.primaries,
    context: evaluation.context,
    slotStats: evaluation.slotStats,
    hotKeys: evaluation.hotKeys ?? null,
    scaleIn: evaluation.scaleIn,
  };
}

function opened(
  evaluation: ScaleEvaluation,
  read: DirectionRead,
  direction: ScaleDirection,
  now: number,
  id: string,
): ScaleRecommendation {
  const target = read.target;
  return {
    id,
    clusterId: evaluation.clusterId,
    direction,
    status: 'open',
    openedAt: now,
    updatedAt: now,
    lastRecommendedAt: now,
    quietMs: 0,
    quietCountedAt: null,
    revision: 0,
    highestTarget: target,
    highestShards: evaluation.currentShards,
    countSince: now,
    closedAt: null,
    currentShards: evaluation.currentShards,
    targetShards: target,
    uncappedTarget: read.uncappedTarget,
    rules: read.rules,
    evidence: evidenceOf(evaluation),
    targetHistory: [{ at: now, from: null, to: target }],
    snooze: null,
    actedOn: null,
    clearedReason: null,
    clearedBlockers: null,
  };
}

const usesMemory = (record: Pick<ScaleRecommendation, 'rules'>) =>
  record.rules.includes('memory') || record.rules.includes('memory_forecast');

/**
 * One step of a recommendation's life, run after each evaluation: open, update in
 * place, clear after 24 measured hours in which its condition does not hold, end a
 * snooze, and mark acted on when the shard count moves the recommended way. Scale out
 * clears after 24 hours under the line, scale in after 24 hours in which one shard
 * fewer is not recommended.
 */
export function advanceScaleRecommendation(input: ScaleLifetimeInput): ScaleLifetimeStep {
  const { now, evaluation } = input;
  // Opening, raising the target and ending a snooze need this minute itself to be
  // complete, not an earlier complete minute.
  const fresh = evaluation.latestCompleteAt === now;
  if (!input.open) {
    const direction = input.direction ?? 'out';
    const read = readOf(evaluation, direction);
    if (!read.recommended || input.hold || !fresh) {
      return { created: null, updated: null, events: [] };
    }
    const record = opened(evaluation, read, direction, now, input.newId());
    return { created: record, updated: null, events: [{ kind: 'opened', record }] };
  }

  // A minute older than the record's last write (a slow tick, or another monitor) must
  // not change it: a later growth of the shard count would then not be seen.
  if (now < input.open.updatedAt) return { created: null, updated: null, events: [] };
  const record: ScaleRecommendation = structuredClone(input.open);
  const direction = record.direction;
  const read = readOf(evaluation, direction);
  const shardStep = shardCountStep(record, evaluation, now);
  if (shardStep.actedOn) return shardStep.actedOn;
  let changed = shardStep.changed;
  const shards = evaluation.currentShards;

  if (read.recommended) {
    if (!fresh) return { created: null, updated: changed ? record : null, events: [] };
    const previous = record.targetShards;
    const target = read.target;
    Object.assign(record, {
      currentShards: shards,
      targetShards: target,
      uncappedTarget: read.uncappedTarget,
      rules: read.rules,
      evidence: evidenceOf(evaluation),
      lastRecommendedAt: now,
      updatedAt: now,
    });
    // Only a measured minute restarts the clear clock.
    if (evaluation.latestMinuteMeasured) {
      record.quietMs = 0;
      record.quietCountedAt = null;
    }
    if (target !== previous) {
      record.targetHistory = cappedHistory([
        ...record.targetHistory,
        { at: now, from: previous, to: target },
      ]);
    }
    // The snooze ends early when the target moves past what it was when snoozed: above
    // it for scale out, below it for scale in.
    const snoozeEnded = record.snooze !== null && further(direction, target, record.snooze.target);
    if (snoozeEnded) record.snooze = null;
    // A target that swings back and forth is announced only when it passes the furthest
    // target already announced, kept in highestTarget (the lowest one for scale in).
    const announce =
      !record.snooze && (further(direction, target, record.highestTarget) || snoozeEnded);
    if (announce && further(direction, target, record.highestTarget)) {
      record.highestTarget = target;
    }
    const events: ScaleLifetimeEvent[] = announce
      ? [{ kind: 'target_raised', record, from: previous }]
      : [];
    return { created: null, updated: record, events };
  }

  // Removing a shard is no longer safe: a scale-in recommendation clears at once.
  // no maxmemory and an unreadable used_memory are read from the current primaries,
  // so they clear even when this minute has no CPU reading. The other safety blockers
  // wait for a measured minute.
  const unsafe = direction === 'in' ? scaleInClearBlockers(evaluation) : [];
  if (unsafe.length > 0) return clearUnsafeScaleIn(record, now, unsafe);
  // Only measured minutes move the clock: a minute with no tick, or with a primary
  // missing, neither counts toward the 24 hours nor restarts them.
  if (!evaluation.latestMinuteMeasured) {
    return { created: null, updated: changed ? record : null, events: [] };
  }
  // A minute over the line restarts the clock, so a load that comes back keeps the
  // same recommendation while the window fills again.
  if (read.minuteHolds) {
    record.quietMs = 0;
    record.quietCountedAt = null;
  } else if (record.quietCountedAt === null || now - record.quietCountedAt > QUIET_GAP_MS) {
    record.quietCountedAt = now;
  } else if (now > record.quietCountedAt) {
    record.quietMs += now - record.quietCountedAt;
    record.quietCountedAt = now;
  }
  record.updatedAt = now;
  if (record.quietMs >= SCALE_CLEAR_AFTER_MS) {
    record.status = 'cleared';
    record.closedAt = now;
    record.clearedReason = 'cleared';
    return {
      created: null,
      updated: record,
      events: record.snooze ? [] : [{ kind: 'cleared', record }],
    };
  }
  return { created: null, updated: record, events: [] };
}

// The part of a step that does not depend on the per-slot facts: a snooze that ran out,
// and the shard count. A count that moved the recommended way marks the record acted
// on; one that moved the other way is the new current count. It changes record in place.
function shardCountStep(
  record: ScaleRecommendation,
  evaluation: ScaleEvaluation,
  now: number,
): { changed: boolean; actedOn: ScaleLifetimeStep | null } {
  let changed = false;
  if (record.snooze && record.snooze.until <= now) {
    record.snooze = null;
    changed = true;
  }
  const shards = evaluation.currentShards;
  // An observation taken before the record was last written, by another monitor or a
  // later tick, is older than the shard count the record holds.
  const readable = evaluation.state !== 'not_supported' && shards > 0 && now >= record.updatedAt;
  // A record stored before countSince starts the hour on this tick, so an increase
  // already in place is not treated as settled immediately.
  if (readable && record.direction === 'in' && record.countSince == null) {
    record.countSince = now;
    changed = true;
  }
  // A higher count raises the scale-in baseline once it has lasted an hour. Until then
  // a primary that appears and leaves is not a shard removed. After that, removing a
  // shard from the new count is.
  if (
    readable &&
    record.direction === 'in' &&
    evaluation.latestCompleteAt === now &&
    shards > record.highestShards &&
    shards === record.currentShards &&
    record.countSince != null &&
    now - record.countSince >= SCALE_SETTLE_MS
  ) {
    record.highestShards = shards;
    record.updatedAt = now;
    changed = true;
  }
  // Acted on only past the extreme count seen while open. For scale out that is the
  // highest count, so a primary drained to no slots and refilled on a replacement node
  // is not a shard added. For scale in it is the baseline above, so a primary that
  // appears and leaves within the hour is not a shard removed.
  if (readable && further(record.direction, shards, record.highestShards)) {
    const before = record.highestShards;
    record.status = 'acted_on';
    record.closedAt = now;
    record.updatedAt = now;
    record.highestShards = shards;
    record.actedOn = {
      at: now,
      shardsBefore: before,
      shardsAfter: shards,
      // The load the recommendation was made on, not a window the change may have
      // already reached into.
      before: beforeOf(record, evaluation),
      topology: evaluation.topology,
      stableSince: now,
      after: null,
      verdict: 'pending',
      verdictAt: null,
      detail: null,
    };
    return {
      changed: true,
      actedOn: {
        created: null,
        updated: record,
        events: record.snooze ? [] : [{ kind: 'acted_on', record }],
      },
    };
  }
  if (readable && shards !== record.currentShards) {
    record.currentShards = shards;
    // The count the record holds is this observation's. An older one must not replace it.
    record.updatedAt = now;
    // Scale in removes one shard at a time, from whatever the count is now. The hour
    // a higher count must last starts over with the new count.
    if (record.direction === 'in') {
      record.countSince = now;
      const previous = record.targetShards;
      record.targetShards = shards - 1;
      record.uncappedTarget = shards - 1;
      if (record.targetShards !== previous) {
        record.targetHistory = cappedHistory([
          ...record.targetHistory,
          { at: now, from: previous, to: record.targetShards },
        ]);
      }
    }
    changed = true;
  }
  return { changed, actedOn: null };
}

/**
 * The step of a held minute, when the per-slot or placement facts could not be read:
 * current memory can still make an open scale-in unsafe. Otherwise follow the
 * shard count and snooze without opening a recommendation or moving its quiet clock.
 */
export function holdScaleRecommendation(
  open: ScaleRecommendation,
  evaluation: ScaleEvaluation,
  now: number,
): ScaleLifetimeStep {
  if (now < open.updatedAt) return { created: null, updated: null, events: [] };
  const record: ScaleRecommendation = structuredClone(open);
  const step = shardCountStep(record, evaluation, now);
  if (step.actedOn) return step.actedOn;
  if (record.direction === 'in' && evaluation.latestCompleteAt === now) {
    const unsafe = currentScaleInMemoryBlockers(evaluation);
    if (unsafe.length > 0) return clearUnsafeScaleIn(record, now, unsafe);
  }
  return { created: null, updated: step.changed ? record : null, events: [] };
}

// Keeps the first target and the most recent ones, so the row does not grow without end.
function cappedHistory(history: ScaleTargetChange[]): ScaleTargetChange[] {
  if (history.length <= SCALE_TARGET_HISTORY_MAX + 1) return history;
  return [history[0], ...history.slice(-SCALE_TARGET_HISTORY_MAX)];
}

/** Closes an open recommendation at once, when its cluster's setting is turned off. */
export function clearScaleRecommendation(
  open: ScaleRecommendation,
  now: number,
  reason: 'disabled' | 'scale_out' = 'disabled',
): { updated: ScaleRecommendation; events: ScaleLifetimeEvent[] } {
  const closedAt = Math.max(open.updatedAt, now);
  const record: ScaleRecommendation = {
    ...structuredClone(open),
    status: 'cleared',
    closedAt,
    updatedAt: closedAt,
    clearedReason: reason,
  };
  return { updated: record, events: open.snooze ? [] : [{ kind: 'cleared', record }] };
}

export function snoozeScaleRecommendation(
  open: ScaleRecommendation,
  days: ScaleSnoozeDays,
  note: string | null,
  by: { userId: string; email: string | null } | null,
  now: number,
): ScaleRecommendation {
  return {
    ...structuredClone(open),
    updatedAt: Math.max(open.updatedAt, now),
    snooze: { at: now, until: now + days * DAY_MS, note, target: open.targetShards, by },
  };
}

export interface ScaleFollowStep {
  record: ScaleRecommendation;
  changed: boolean;
  // The after window, once it has ended: the caller evaluates it and judges.
  due: { from: number; to: number } | null;
}

/**
 * Follows an acted-on recommendation until its after window can be read: a window of
 * the configured length (two hours by default) that starts once the slot-owning
 * primaries and their slot counts have not changed for an hour, so no slot migration
 * is moving them.
 */
export function followActedOn(
  pending: ScaleRecommendation,
  evaluation: ScaleEvaluation,
  windowMinutes: number,
  now: number,
): ScaleFollowStep {
  const actedOn = pending.actedOn;
  if (!actedOn || actedOn.verdict !== 'pending')
    return { record: pending, changed: false, due: null };
  const record: ScaleRecommendation = structuredClone(pending);
  const follow = record.actedOn as NonNullable<ScaleRecommendation['actedOn']>;
  let changed = false;
  if (
    evaluation.state !== 'not_supported' &&
    evaluation.topology !== '' &&
    evaluation.topology !== follow.topology
  ) {
    follow.topology = evaluation.topology;
    follow.stableSince = now;
    if (further(record.direction, evaluation.currentShards, follow.shardsBefore)) {
      follow.shardsAfter = evaluation.currentShards;
    }
    record.updatedAt = Math.max(record.updatedAt, now);
    changed = true;
  }
  // The deadline comes first: a window that is due but never judged (a primary that
  // stays down) must not keep the verdict pending.
  if (now - follow.at >= SCALE_JUDGE_DEADLINE_MS) {
    return {
      record: verdictOf(
        record,
        'inconclusive',
        null,
        'The load after the change could not be measured within 7 days.',
        now,
      ),
      changed: true,
      due: null,
    };
  }
  const from = follow.stableSince + SCALE_SETTLE_MS;
  const to = from + windowMinutes * 60_000;
  if (now >= to) return { record, changed, due: { from, to } };
  return { record, changed, due: null };
}

function verdictOf(
  record: ScaleRecommendation,
  verdict: ScaleActedOnVerdict,
  after: NonNullable<ScaleRecommendation['actedOn']>['after'],
  detail: string,
  now: number,
): ScaleRecommendation {
  const actedOn = record.actedOn as NonNullable<ScaleRecommendation['actedOn']>;
  return {
    ...record,
    updatedAt: Math.max(record.updatedAt, now),
    actedOn: { ...actedOn, after, verdict, verdictAt: now, detail },
  };
}

const rose = (before: number | null, after: number | null): boolean =>
  before !== null && after !== null && after > before;

const percentText = (value: number | null) =>
  value === null ? 'unknown' : `${Math.round(value * 100)}%`;

/**
 * The verdict, in the outcomes ledger's vocabulary, from an evaluation of the after
 * window: improved when no rule fires, no_change when one still does, worse when the
 * average of a rule that fired rose, inconclusive when the window was not covered or a
 * rule that fired could not be read in it. After a shard was removed the load is meant
 * to rise: improved when it stays under the scale-out lines, worse when a scale-out rule
 * fires.
 */
export function judgeActedOn(
  pending: ScaleRecommendation,
  after: ScaleEvaluation,
  window: { from: number; to: number },
  now: number,
): ScaleRecommendation {
  const actedOn = pending.actedOn as NonNullable<ScaleRecommendation['actedOn']>;
  const measured = { cpuAvg: after.cpu.avg, memoryAvg: after.memory.avg, ...window };
  const windowText = afterWindowText(window);
  if (after.state === 'not_supported' || after.coverage < SCALE_MIN_COVERAGE) {
    return verdictOf(
      pending,
      'inconclusive',
      measured,
      `The ${windowText} was not covered by enough samples.`,
      now,
    );
  }
  // The count went back. Measuring the restored cluster would judge a removal, or an
  // addition, that is no longer there.
  if (!further(pending.direction, after.currentShards, actedOn.shardsBefore)) {
    return verdictOf(
      pending,
      'inconclusive',
      measured,
      'The shard count is no longer past the count from before the change.',
      now,
    );
  }
  const neededMinutes = SCALE_MIN_COVERAGE * ((window.to - window.from) / 60_000);
  const readable: Record<ScaleRule, boolean> = {
    cpu: after.cpu.ran && after.cpu.avg !== null && after.cpu.coveredMinutes >= neededMinutes,
    memory:
      after.memory.applies &&
      after.memory.avg !== null &&
      after.memory.coveredMinutes >= neededMinutes,
    memory_forecast: after.memory.forecast !== null,
  };
  const unread = pending.rules.filter((rule) => !readable[rule]);
  if (unread.length > 0) {
    return verdictOf(
      pending,
      'inconclusive',
      measured,
      `The ${unread.map((rule) => SCALE_RULE_TEXT[rule]).join(' and ')} could not be read in the ${windowText}.`,
      now,
    );
  }
  const summary = `CPU average ${percentText(actedOn.before.cpuAvg)} before, ${percentText(after.cpu.avg)} after; memory average ${percentText(actedOn.before.memoryAvg)} before, ${percentText(after.memory.avg)} after.`;
  const fires = after.cpu.fired || after.memory.fired || after.memory.forecast?.fired === true;
  if (pending.direction === 'in') {
    return fires
      ? verdictOf(pending, 'worse', measured, `A scale-out rule fires. ${summary}`, now)
      : verdictOf(
          pending,
          'improved',
          measured,
          `The load stays under the scale-out lines. ${summary}`,
          now,
        );
  }
  const cpuRose = pending.rules.includes('cpu') && rose(actedOn.before.cpuAvg, after.cpu.avg);
  const memoryRose = usesMemory(pending) && rose(actedOn.before.memoryAvg, after.memory.avg);
  if (cpuRose || memoryRose) {
    return verdictOf(pending, 'worse', measured, `The load rose. ${summary}`, now);
  }
  if (fires) {
    return verdictOf(pending, 'no_change', measured, `A rule still fires. ${summary}`, now);
  }
  return verdictOf(pending, 'improved', measured, `No rule fires. ${summary}`, now);
}

const SCALE_RULE_TEXT: Record<ScaleRule, string> = {
  cpu: 'CPU rule',
  memory: 'memory rule',
  memory_forecast: 'memory forecast',
};

// Scale in was decided on the 14-day averages. The short window is the scale-out
// evidence, and it is only the fallback when the scale-in read was not stored.
function beforeOf(
  record: ScaleRecommendation,
  evaluation: ScaleEvaluation,
): { cpuAvg: number | null; memoryAvg: number | null } {
  const scaleIn = record.direction === 'in' ? record.evidence.scaleIn : null;
  return {
    cpuAvg: scaleIn?.cpu.avg ?? record.evidence.cpu.avg ?? evaluation.cpu.avg,
    memoryAvg: scaleIn?.memory.avg ?? record.evidence.memory.avg ?? evaluation.memory.avg,
  };
}

function afterWindowText(window: { from: number; to: number }): string {
  const span = Math.max(1, Math.round((window.to - window.from) / 60_000));
  return `${span}-minute window after the change`;
}

function clearUnsafeScaleIn(
  record: ScaleRecommendation,
  now: number,
  unsafe: ScaleInBlocker[],
): ScaleLifetimeStep {
  Object.assign(record, {
    status: 'cleared',
    closedAt: now,
    updatedAt: now,
    clearedReason: 'conditions_changed',
    clearedBlockers: unsafe,
  });
  return {
    created: null,
    updated: record,
    events: record.snooze ? [] : [{ kind: 'cleared', record, reason: 'conditions_changed' }],
  };
}

function currentScaleInMemoryBlockers(evaluation: ScaleEvaluation): ScaleInBlocker[] {
  const blockers: ScaleInBlocker[] = [];
  if (evaluation.primaries.some((primary) => primary.maxmemory <= 0)) blockers.push('no_maxmemory');
  if (evaluation.primaries.some((primary) => primary.usedMemory === null)) blockers.push('memory_unreadable');
  return blockers;
}

// Blockers that clear a scale-in recommendation on this evaluation. A measured minute
// clears on every safety blocker. An unmeasured one clears only on what the current
// primaries show: no maxmemory, or a used_memory that could not be read.
function scaleInClearBlockers(evaluation: ScaleEvaluation): ScaleInBlocker[] {
  const present = evaluation.scaleIn?.blockers ?? [];
  const blockers = new Set<ScaleInBlocker>();
  if (evaluation.latestMinuteMeasured) {
    for (const blocker of present) {
      if (SCALE_IN_SAFETY_BLOCKERS.includes(blocker)) blockers.add(blocker);
    }
  } else if (present.includes('no_maxmemory')) {
    blockers.add('no_maxmemory');
  }
  for (const blocker of currentScaleInMemoryBlockers(evaluation)) blockers.add(blocker);
  return [...blockers];
}
