import { scaleOutTitle, type ScaleRecommendation } from '@betterdb/shared';

export const percent = (value: number | null | undefined): string =>
  value === null || value === undefined ? 'unknown' : `${Math.round(value * 100)}%`;

/** Why the recommendation was made, in one or two sentences. */
export function scaleReason(record: Pick<ScaleRecommendation, 'rules' | 'evidence'>): string {
  const parts: string[] = [];
  const { cpu, memory } = record.evidence;
  if (record.rules.includes('cpu')) {
    parts.push(`CPU averaged ${percent(cpu.avg)} across the primaries, busiest ${percent(cpu.max)}.`);
  }
  if (record.rules.includes('memory')) {
    parts.push(`Memory averaged ${percent(memory.avg)} of maxmemory, busiest ${percent(memory.max)}.`);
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
  return `${clusterName}: ${scaleOutTitle(record.currentShards, record.targetShards)}. ${scaleReason(record)}${cap}`;
}

export function scaleClearedMessage(
  clusterName: string,
  record: ScaleRecommendation,
  reason: 'cleared' | 'acted_on' | 'disabled',
): string {
  if (reason === 'acted_on' && record.actedOn) {
    return `${clusterName}: the shard count went from ${record.actedOn.shardsBefore} to ${record.actedOn.shardsAfter}. BetterDB recommended this change; it was made outside BetterDB. The load after the change is measured next.`;
  }
  if (reason === 'disabled') {
    return `${clusterName}: scaling recommendations were turned off, so the open recommendation is cleared.`;
  }
  return `${clusterName}: the scaling recommendation cleared. The load has been under the line for 24 hours.`;
}
