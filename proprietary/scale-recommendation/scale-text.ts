import {
  SCALE_IN_AVG_PERCENT,
  SCALE_IN_HISTORY_DAYS,
  SCALE_IN_MAX_PERCENT,
  scaleTitle,
  type ScaleRecommendation,
  type ScaleRecommendationClearedReason,
} from '@betterdb/shared';

export const percent = (value: number | null | undefined): string =>
  value === null || value === undefined ? 'unknown' : `${Math.round(value * 100)}%`;

/** Why the recommendation was made, in one or two sentences. */
export function scaleReason(
  record: Pick<ScaleRecommendation, 'direction' | 'rules' | 'evidence'>,
): string {
  if (record.direction === 'in') {
    const scaleIn = record.evidence.scaleIn;
    return `On each of the last ${SCALE_IN_HISTORY_DAYS} days, busiest hour included, CPU and memory stayed at or under ${SCALE_IN_AVG_PERCENT}% on average and ${SCALE_IN_MAX_PERCENT}% on the busiest primary. CPU averaged ${percent(scaleIn?.cpu.avg)}, memory ${percent(scaleIn?.memory.avg)}.`;
  }
  const parts: string[] = [];
  const { cpu, memory } = record.evidence;
  if (record.rules.includes('cpu')) {
    parts.push(
      `CPU averaged ${percent(cpu.avg)} across the primaries, busiest ${percent(cpu.max)}.`,
    );
  }
  if (record.rules.includes('memory')) {
    parts.push(
      `Memory averaged ${percent(memory.avg)} of maxmemory, busiest ${percent(memory.max)}.`,
    );
  }
  if (record.rules.includes('memory_forecast') && memory.forecast?.reachesLimitAt) {
    parts.push(
      `At the current growth, memory reaches maxmemory on ${new Date(memory.forecast.reachesLimitAt).toISOString().slice(0, 10)}.`,
    );
  }
  return parts.join(' ');
}

export function scaleRecommendedMessage(clusterName: string, record: ScaleRecommendation): string {
  const cap =
    record.uncappedTarget > record.targetShards
      ? ` The load needs ${record.uncappedTarget} shards, more than double; the target is capped at ${record.targetShards}.`
      : '';
  return `${clusterName}: ${scaleTitle(record.direction, record.currentShards, record.targetShards)}. ${scaleReason(record)}${cap}`;
}

export function scaleClearedMessage(
  clusterName: string,
  record: ScaleRecommendation,
  reason: ScaleRecommendationClearedReason,
  // For `disabled`: the whole feature was turned off, not only scale in.
  featureOff = true,
): string {
  if (reason === 'acted_on' && record.actedOn) {
    return `${clusterName}: the shard count went from ${record.actedOn.shardsBefore} to ${record.actedOn.shardsAfter}. BetterDB recommended this change; it was made outside BetterDB. The load after the change is measured next.`;
  }
  if (reason === 'disabled') {
    return record.direction === 'in' && !featureOff
      ? `${clusterName}: scale in was turned off, so the recommendation to remove a shard is cleared.`
      : `${clusterName}: scaling recommendations were turned off, so the open recommendation is cleared.`;
  }
  if (reason === 'conditions_changed') {
    return `${clusterName}: the recommendation to remove a shard cleared. Removing a shard is no longer safe: the load, the projection or the memory check changed.`;
  }
  if (reason === 'scale_out') {
    return `${clusterName}: the cluster now needs more shards, so the recommendation to remove one is cleared.`;
  }
  if (record.direction === 'in') {
    return `${clusterName}: the recommendation to remove a shard cleared. Its conditions have not held for 24 hours.`;
  }
  return `${clusterName}: the scaling recommendation cleared. The load has been under the line for 24 hours.`;
}
