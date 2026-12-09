import {
  SCALE_IN_AVG_PERCENT,
  SCALE_IN_HISTORY_DAYS,
  SCALE_IN_MAX_PERCENT,
  SCALE_IN_MEMORY_HEADROOM,
  SCALE_IN_RETENTION_DAYS,
  SCALE_NOT_SUPPORTED_TEXT,
  SCALE_RULE_LABELS,
  scaleOutTitle,
  scaleTitle,
  type ScaleEvaluation,
  type ScaleInBlocker,
  type ScaleInRead,
  type ScaleKeyLevel,
  type ScaleNote,
  type ScaleRecommendation,
  type ScaleRecommendationCommunityView,
  type ScaleState,
} from '@betterdb/shared';

export const STATE_LABELS: Record<ScaleState, string> = {
  not_supported: 'Not supported',
  collecting: 'Collecting data',
  ok: 'No change needed',
  rebalance_first: 'Rebalance first',
  key_level: 'Key level',
  recommended: 'Recommended',
};

export const percent = (value: number | null | undefined): string =>
  value === null || value === undefined ? '-' : `${Math.round(value * 100)}%`;

const minutes = (ms: number) => Math.max(1, Math.ceil(ms / 60_000));

const NOTES: Record<ScaleNote, string> = {
  uneven_load:
    'Load is uneven: one primary is much busier than the rest. Moving slots is not available on this cluster, so the recommendation is to add shards.',
  hot_key_unchecked:
    'BetterDB could not check whether a single key or hash tag causes this load.',
  memory_left_out: 'Memory is left out: a primary has no maxmemory set.',
  cpu_left_out: 'CPU is left out: fewer than half of the primaries report a usable CPU reading.',
  cap_applied: 'The load needs more than double the current shard count.',
  slot_stats_off:
    'Per-slot stats are off. With cluster-slot-stats-enabled yes, BetterDB can check for a hot key or hash tag, offer slot moves first, and project the CPU of each shard.',
  hot_key_present:
    'A hot key or hash tag was also found. The other primaries are over the line without it, so the recommendation stands.',
};

export function noteText(note: ScaleNote, hotKeys?: ScaleKeyLevel | null): string {
  if (note === 'hot_key_present' && hotKeys && hotKeys.slots.length > 0) {
    const slots = hotKeys.slots.join(', ');
    return `${NOTES[note]} Hot slot${hotKeys.slots.length === 1 ? '' : 's'}: ${slots}.`;
  }
  return NOTES[note];
}

const windowText = (minutesLong: number) => {
  if (minutesLong % 60 !== 0) return `${minutesLong} minutes`;
  const hours = minutesLong / 60;
  return `${hours} hour${hours === 1 ? '' : 's'}`;
};

/** The state in one sentence. */
export function stateSentence(evaluation: ScaleEvaluation | null, windowMinutes: number): string {
  if (!evaluation) return 'BetterDB has not evaluated this cluster yet. The first result comes within a minute.';
  switch (evaluation.state) {
    case 'not_supported':
      return evaluation.reason ? SCALE_NOT_SUPPORTED_TEXT[evaluation.reason] : 'Not supported.';
    case 'collecting':
      return `Collecting data. A result is ready in about ${minutes(evaluation.readyInMs ?? 0)} minutes.`;
    case 'ok':
      return `No change needed. Over the last ${windowText(windowMinutes)} the cluster stayed under the CPU and memory lines.`;
    case 'rebalance_first':
      return 'One primary carries most of the load and slot moves can spread it. Move slots first; see the slot placement plan on this page.';
    case 'key_level':
      return `A single key or hash tag explains the load on slot${(evaluation.keyLevel?.slots.length ?? 0) === 1 ? '' : 's'} ${evaluation.keyLevel?.slots.join(', ') ?? ''}. More shards would not spread it.`;
    case 'recommended':
      return `${scaleOutTitle(evaluation.currentShards, evaluation.targetShards ?? evaluation.currentShards)}.`;
  }
}

export function communitySentence(view: ScaleRecommendationCommunityView): string {
  if (view.direction) {
    return 'This cluster has a scaling recommendation. Details are available on Pro.';
  }
  if (view.state === 'not_supported' && view.reason) return SCALE_NOT_SUPPORTED_TEXT[view.reason];
  if (view.state === 'collecting') return 'Collecting data.';
  if (view.state === null) return 'BetterDB has not evaluated this cluster yet.';
  return 'No scaling recommendation for this cluster.';
}

export function ruleSentences(record: Pick<ScaleRecommendation, 'rules' | 'evidence'>, windowMinutes: number): string[] {
  const { cpu, memory } = record.evidence;
  return record.rules.map((rule) => {
    switch (rule) {
      case 'cpu':
        return `${SCALE_RULE_LABELS.cpu}: average ${percent(cpu.avg)}, busiest primary ${percent(cpu.max)} over the last ${windowText(windowMinutes)}.`;
      case 'memory':
        return `${SCALE_RULE_LABELS.memory}: average ${percent(memory.avg)} of maxmemory, busiest primary ${percent(memory.max)} over the last ${windowText(windowMinutes)}.`;
      case 'memory_forecast':
        return memory.forecast?.reachesLimitAt
          ? `${SCALE_RULE_LABELS.memory_forecast}: at the growth of the last ${Math.round(memory.forecast.spanHours / 24)} days, memory reaches maxmemory on ${new Date(memory.forecast.reachesLimitAt).toLocaleDateString()}.`
          : `${SCALE_RULE_LABELS.memory_forecast}: memory is growing toward maxmemory.`;
    }
  });
}

export function outcomeSentence(record: ScaleRecommendation, windowMinutes = 120): string | null {
  const actedOn = record.actedOn;
  if (!actedOn) return null;
  const change = `The shard count went from ${actedOn.shardsBefore} to ${actedOn.shardsAfter}.`;
  if (actedOn.verdict === 'pending') {
    return `${change} BetterDB measures the load for ${windowText(windowMinutes)} once the slots have stayed put for an hour.`;
  }
  // The scale-in detail says in its own words whether the load stays under the lines.
  if (record.direction === 'in') {
    return `${change} ${actedOn.detail ?? 'The load after the change could not be measured.'}`;
  }
  switch (actedOn.verdict) {
    case 'improved':
      return `${change} No rule fires since. ${actedOn.detail ?? ''}`.trim();
    case 'no_change':
      return `${change} A rule still fires. ${actedOn.detail ?? ''}`.trim();
    case 'worse':
      return `${change} The load rose. ${actedOn.detail ?? ''}`.trim();
    case 'inconclusive':
      return `${change} ${actedOn.detail ?? 'The load after the change could not be measured.'}`;
  }
}

export function historyLine(record: ScaleRecommendation): string {
  const title = scaleTitle(record.direction, record.actedOn?.shardsBefore ?? record.currentShards, record.targetShards);
  const opened = new Date(record.openedAt).toLocaleString();
  if (record.status === 'open') return `${opened}: ${title}. Open.`;
  if (record.status === 'cleared') return `${opened}: ${title}. Cleared.`;
  return `${opened}: ${title}. Acted on: ${record.actedOn?.verdict.replace('_', ' ') ?? 'pending'}.`;
}

const hoursText = (ms: number) => {
  const hours = Math.ceil(ms / 3_600_000);
  return hours >= 48 ? `${Math.ceil(hours / 24)} days` : `${hours} hours`;
};

/** Why one shard fewer is not offered, one sentence per rule that does not hold. */
export function scaleInBlockerText(
  blocker: ScaleInBlocker,
  read: ScaleInRead,
  targetPercent: number,
): string {
  switch (blocker) {
    case 'memory_storage':
      return `Scale in needs ${SCALE_IN_HISTORY_DAYS} days of samples. With STORAGE_TYPE=memory BetterDB keeps 7 days, so scale in cannot be evaluated here. Use SQLite or PostgreSQL storage.`;
    case 'short_retention':
      return `Scale in needs ${SCALE_IN_HISTORY_DAYS} complete days of history, which takes up to ${SCALE_IN_RETENTION_DAYS} days of samples. This installation keeps ${read.retentionDays} ${read.retentionDays === 1 ? 'day' : 'days'}.`;
    case 'no_reading':
      return 'No minute of the last two hours has a reading from every primary, so scale in cannot be judged now.';
    case 'history': {
      const left = read.readyInMs !== null ? ` About ${hoursText(read.readyInMs)} to go.` : '';
      return `Not enough history yet: scale in needs the last ${SCALE_IN_HISTORY_DAYS} complete UTC days, with 80% of the minutes of each covered.${left}`;
    }
    case 'memory_unreadable':
      return `Memory cannot be read for 80% of the last ${SCALE_IN_HISTORY_DAYS} days: a primary had no maxmemory set for part of them.`;
    case 'cpu_unreadable':
      return 'CPU cannot be read on enough primaries, so BetterDB cannot tell whether one shard fewer would cope.';
    case 'eviction_policy':
      return 'A primary has an eviction policy. A cache that evicts is full by design, so the memory check cannot be judged, and fewer shards would mean a smaller cache.';
    case 'no_maxmemory':
      return 'A primary has no maxmemory set, so the memory checks cannot run.';
    case 'floor':
      return `The cluster is at its floor of ${read.floor} ${read.floor === 1 ? 'shard' : 'shards'}.`;
    case 'recent_scale_out':
      return `The shard count grew in the last ${SCALE_IN_HISTORY_DAYS} days${read.lastIncreaseAt ? `, on ${new Date(read.lastIncreaseAt).toLocaleDateString()}` : ''}.`;
    case 'recent_scale_in':
      return `The shard count went down in the last ${SCALE_IN_HISTORY_DAYS} days${read.lastDecreaseAt ? `, on ${new Date(read.lastDecreaseAt).toLocaleDateString()}` : ''}. The days before it were measured with more shards.`;
    case 'recently_cleared':
      return `A recommendation to remove a shard cleared because removing it was no longer safe. None opens again before ${read.reopensAt ? new Date(read.reopensAt).toLocaleString() : 'a day has passed'}.`;
    case 'scale_out':
      return 'A recommendation to add shards is open, snoozed or being measured. Adding shards comes first.';
    case 'load':
      return `In at least one hour of the last ${SCALE_IN_HISTORY_DAYS} days, CPU or memory went over ${SCALE_IN_AVG_PERCENT}% on average or ${SCALE_IN_MAX_PERCENT}% on the busiest primary.`;
    case 'projection':
      return `With one shard fewer, the cluster average at the busiest hour would reach the ${targetPercent}% target, or the load would reach this cluster's scale-out lines.`;
    case 'memory_fit':
      return `The data of at least one primary would not fit on the other primaries with ${SCALE_IN_MEMORY_HEADROOM} times headroom.`;
  }
}

/** The rule scale in checks, in one sentence. */
export const SCALE_IN_RULE = `On each of the last ${SCALE_IN_HISTORY_DAYS} days, busiest hour included, CPU and memory stayed at or under ${SCALE_IN_AVG_PERCENT}% on average and ${SCALE_IN_MAX_PERCENT}% on the busiest primary.`;

/** The 14-day averages and the busiest hour of CPU and memory. */
export function scaleInMeasureLines(read: ScaleInRead): string[] {
  return (
    [
      ['CPU', read.cpu],
      ['Memory', read.memory],
    ] as const
  ).map(([label, measure]) => {
    const hour = measure.busiestHour;
    const busiest = hour
      ? ` Busiest hour ${new Date(hour.from).toLocaleString()}: average ${percent(hour.avg)}, busiest primary ${percent(hour.max)}.`
      : '';
    return `${label}: average ${percent(measure.avg)}, busiest primary ${percent(measure.max)} over ${SCALE_IN_HISTORY_DAYS} days.${busiest}`;
  });
}
