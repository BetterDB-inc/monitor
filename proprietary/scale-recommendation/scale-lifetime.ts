import {
  SCALE_CLEAR_AFTER_MS,
  SCALE_TARGET_HISTORY_MAX,
  type ScaleRule,
  type ScaleTargetChange,
  type ScaleActedOnVerdict,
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
  | { kind: 'cleared'; record: ScaleRecommendation }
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
}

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
  };
}

function opened(evaluation: ScaleEvaluation, now: number, id: string): ScaleRecommendation {
  const target = evaluation.targetShards as number;
  return {
    id,
    clusterId: evaluation.clusterId,
    direction: 'out',
    status: 'open',
    openedAt: now,
    updatedAt: now,
    lastRecommendedAt: now,
    quietMs: 0,
    quietCountedAt: null,
    revision: 0,
    highestTarget: target,
    highestShards: evaluation.currentShards,
    closedAt: null,
    currentShards: evaluation.currentShards,
    targetShards: target,
    uncappedTarget: evaluation.uncappedTarget ?? target,
    rules: evaluation.rules,
    evidence: evidenceOf(evaluation),
    targetHistory: [{ at: now, from: null, to: target }],
    snooze: null,
    actedOn: null,
  };
}

const usesMemory = (record: Pick<ScaleRecommendation, 'rules'>) =>
  record.rules.includes('memory') || record.rules.includes('memory_forecast');

/**
 * One step of a recommendation's life, run after each evaluation: open, update in
 * place, clear after 24 measured hours under the line, end a snooze, and mark acted on
 * when the shard count grows.
 */
export function advanceScaleRecommendation(input: ScaleLifetimeInput): ScaleLifetimeStep {
  const { now, evaluation } = input;
  // Opening, raising the target and ending a snooze need this minute itself to be
  // complete, not an earlier complete minute.
  const fresh = evaluation.latestCompleteAt === now;
  if (!input.open) {
    if (evaluation.state !== 'recommended' || input.hold || !fresh) {
      return { created: null, updated: null, events: [] };
    }
    const record = opened(evaluation, now, input.newId());
    return { created: record, updated: null, events: [{ kind: 'opened', record }] };
  }

  // A minute older than the record's last write (a slow tick, or another monitor) must
  // not change it: a later growth of the shard count would then not be seen.
  if (now < input.open.updatedAt) return { created: null, updated: null, events: [] };
  const record: ScaleRecommendation = structuredClone(input.open);
  const shardStep = shardCountStep(record, evaluation, now);
  if (shardStep.actedOn) return shardStep.actedOn;
  let changed = shardStep.changed;
  const shards = evaluation.currentShards;

  if (evaluation.state === 'recommended') {
    if (!fresh) return { created: null, updated: changed ? record : null, events: [] };
    const previous = record.targetShards;
    const target = evaluation.targetShards as number;
    Object.assign(record, {
      currentShards: shards,
      targetShards: target,
      uncappedTarget: evaluation.uncappedTarget ?? target,
      rules: evaluation.rules,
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
    // The snooze ends early when the target rises above what it was when snoozed.
    const snoozeEnded = record.snooze !== null && target > record.snooze.target;
    if (snoozeEnded) record.snooze = null;
    // A target that swings back and forth is announced only when it passes the highest
    // target already announced.
    const announce = !record.snooze && (target > record.highestTarget || snoozeEnded);
    if (announce) record.highestTarget = Math.max(record.highestTarget, target);
    const events: ScaleLifetimeEvent[] = announce
      ? [{ kind: 'target_raised', record, from: previous }]
      : [];
    return { created: null, updated: record, events };
  }

  // Only measured minutes move the clock: a minute with no tick, or with a primary
  // missing, neither counts toward the 24 hours nor restarts them.
  if (!evaluation.latestMinuteMeasured) {
    return { created: null, updated: changed ? record : null, events: [] };
  }
  // A minute over the line restarts the clock, so a load that comes back keeps the
  // same recommendation while the window fills again. In rebalance first and key level
  // the load is not one more shards would fix, so such a minute counts as quiet.
  const quietState = evaluation.state === 'rebalance_first' || evaluation.state === 'key_level';
  if (evaluation.latestMinuteOver && !quietState) {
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
    return {
      created: null,
      updated: record,
      events: record.snooze ? [] : [{ kind: 'cleared', record }],
    };
  }
  return { created: null, updated: record, events: [] };
}

// The part of a step that does not depend on the per-slot facts: a snooze that ran out,
// and the shard count. It changes record in place.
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
  // Acted on only above the highest count seen while open: a primary drained to no slots
  // and refilled on a replacement node is not a shard added.
  if (readable && shards > record.highestShards) {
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
      before: {
        cpuAvg: record.evidence.cpu.avg ?? evaluation.cpu.avg,
        memoryAvg: record.evidence.memory.avg ?? evaluation.memory.avg,
      },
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
    changed = true;
  }
  return { changed, actedOn: null };
}

/**
 * The step of a held minute, when the per-slot or placement facts could not be read:
 * only a snooze that ran out and the shard count. Nothing opens, the target does not
 * change, nothing clears and the clear clock does not move.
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
): { updated: ScaleRecommendation; events: ScaleLifetimeEvent[] } {
  const record: ScaleRecommendation = {
    ...structuredClone(open),
    status: 'cleared',
    closedAt: now,
    updatedAt: Math.max(open.updatedAt, now),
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
 * Follows an acted-on recommendation until its after window can be read: a 2-hour
 * window (the evaluation window) that starts once the slot-owning primaries and their
 * slot counts have not changed for an hour, so no slot migration is moving them.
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
    if (evaluation.currentShards > follow.shardsBefore) {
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
 * rule that fired could not be read in it.
 */
export function judgeActedOn(
  pending: ScaleRecommendation,
  after: ScaleEvaluation,
  window: { from: number; to: number },
  now: number,
): ScaleRecommendation {
  const actedOn = pending.actedOn as NonNullable<ScaleRecommendation['actedOn']>;
  const measured = { cpuAvg: after.cpu.avg, memoryAvg: after.memory.avg, ...window };
  if (after.state === 'not_supported' || after.coverage < SCALE_MIN_COVERAGE) {
    return verdictOf(
      pending,
      'inconclusive',
      measured,
      'The two hours after the change were not covered by enough samples.',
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
      `The ${unread.map((rule) => SCALE_RULE_TEXT[rule]).join(' and ')} could not be read in the two hours after the change.`,
      now,
    );
  }
  const cpuRose = pending.rules.includes('cpu') && rose(actedOn.before.cpuAvg, after.cpu.avg);
  const memoryRose = usesMemory(pending) && rose(actedOn.before.memoryAvg, after.memory.avg);
  const summary = `CPU average ${percentText(actedOn.before.cpuAvg)} before, ${percentText(after.cpu.avg)} after; memory average ${percentText(actedOn.before.memoryAvg)} before, ${percentText(after.memory.avg)} after.`;
  if (cpuRose || memoryRose) {
    return verdictOf(pending, 'worse', measured, `The load rose. ${summary}`, now);
  }
  const fires = after.cpu.fired || after.memory.fired || after.memory.forecast?.fired === true;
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
