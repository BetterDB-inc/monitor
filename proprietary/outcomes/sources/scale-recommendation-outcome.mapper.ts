import {
  scaleRecommendationPath,
  type OutcomeMetric,
  type OutcomeRecord,
  type OutcomeVerdict,
  type ScaleActedOnVerdict,
  type ScaleRecommendation,
} from '@betterdb/shared';
import { outcomeId } from '../outcome-source';

const VERDICTS: Record<ScaleActedOnVerdict, OutcomeVerdict> = {
  pending: 'pending',
  improved: 'improved',
  no_change: 'no_change',
  worse: 'worse',
  inconclusive: 'inconclusive',
};

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

function metricOf(record: ScaleRecommendation): OutcomeMetric | null {
  const actedOn = record.actedOn;
  if (!actedOn) return null;
  // The rule that led: CPU when it fired, memory otherwise.
  const cpu = record.rules.includes('cpu');
  const before = cpu ? actedOn.before.cpuAvg : actedOn.before.memoryAvg;
  if (before === null) return null;
  const measured = actedOn.after ? (cpu ? actedOn.after.cpuAvg : actedOn.after.memoryAvg) : null;
  return {
    label: cpu ? 'Cluster CPU average' : 'Cluster memory average, of maxmemory',
    unit: 'rate',
    before,
    projected: (before * actedOn.shardsBefore) / actedOn.shardsAfter,
    measured,
    lowerIsBetter: true,
  };
}

/**
 * A recommendation that was acted on: the shard count was changed outside BetterDB, in
 * the direction BetterDB recommended, and the load after it is judged against before.
 * The projected value is the load spread over the new count, in either direction.
 */
export function scaleRecommendationOutcomeOf(record: ScaleRecommendation): OutcomeRecord | null {
  const actedOn = record.actedOn;
  if (record.status !== 'acted_on' || !actedOn) return null;
  const changed = Math.abs(actedOn.shardsAfter - actedOn.shardsBefore);
  const verdict = VERDICTS[actedOn.verdict] ?? 'inconclusive';
  return {
    id: outcomeId('scale_recommendation', record.id),
    source: 'scale_recommendation',
    sourceId: record.id,
    connectionId: record.clusterId,
    kind: record.direction === 'in' ? 'scale_in' : 'scale_out',
    title: `${record.direction === 'in' ? 'Removed' : 'Added'} ${plural(changed, 'shard')} (${actedOn.shardsBefore} to ${actedOn.shardsAfter})`,
    detail: `Recommended by BetterDB and made outside it. ${actedOn.detail ?? 'The load after the change is being measured.'}`,
    trigger: 'manual',
    actor: null,
    startedAt: actedOn.at,
    endedAt: actedOn.at,
    verifiedAt: actedOn.verdictAt,
    verdict,
    metric: metricOf(record),
    revertedBySourceId: null,
    link: scaleRecommendationPath(record.clusterId),
  };
}
