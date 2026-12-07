import {
  SCALE_NOT_SUPPORTED_TEXT,
  SCALE_RULE_LABELS,
  scaleOutTitle,
  type ScaleEvaluation,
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

const windowText = (minutesLong: number) =>
  minutesLong % 60 === 0 ? `${minutesLong / 60} hours` : `${minutesLong} minutes`;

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

export function outcomeSentence(record: ScaleRecommendation): string | null {
  const actedOn = record.actedOn;
  if (!actedOn) return null;
  const change = `The shard count went from ${actedOn.shardsBefore} to ${actedOn.shardsAfter}.`;
  switch (actedOn.verdict) {
    case 'pending':
      return `${change} BetterDB measures the load for two hours once the slots have stayed put for an hour.`;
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
  const title = scaleOutTitle(record.actedOn?.shardsBefore ?? record.currentShards, record.targetShards);
  const opened = new Date(record.openedAt).toLocaleString();
  if (record.status === 'open') return `${opened}: ${title}. Open.`;
  if (record.status === 'cleared') return `${opened}: ${title}. Cleared.`;
  return `${opened}: ${title}. Acted on: ${record.actedOn?.verdict.replace('_', ' ') ?? 'pending'}.`;
}
