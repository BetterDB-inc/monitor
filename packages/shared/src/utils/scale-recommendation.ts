import { z } from 'zod';
import {
  DEFAULT_SCALE_RECOMMENDATION_SETTINGS,
  type ScaleDirection,
  type ScaleRecommendationSettings,
} from '../types/scale-recommendation.types';

const percent = (min: number, max: number) => z.number().int().min(min).max(max);

const scaleSettingsFields = z.object({
  enabled: z.boolean(),
  cpuAvgPercent: percent(30, 95),
  cpuMaxPercent: percent(30, 99),
  cpuMaxAvgFloorPercent: percent(30, 99),
  memoryAvgPercent: percent(30, 95),
  memoryMaxPercent: percent(30, 99),
  memoryMaxAvgFloorPercent: percent(30, 99),
  windowMinutes: z.number().int().min(30).max(24 * 60),
  targetPercent: percent(30, 65),
  forecastDays: z.number().int().min(1).max(30).nullable(),
  scaleIn: z.boolean(),
});

function crossFieldProblems(settings: ScaleRecommendationSettings): string[] {
  const problems: string[] = [];
  for (const [name, avg, max, floor] of [
    ['cpu', settings.cpuAvgPercent, settings.cpuMaxPercent, settings.cpuMaxAvgFloorPercent],
    [
      'memory',
      settings.memoryAvgPercent,
      settings.memoryMaxPercent,
      settings.memoryMaxAvgFloorPercent,
    ],
  ] as const) {
    if (max < avg) problems.push(`${name}MaxPercent: must not be below ${name}AvgPercent`);
    if (floor > avg) problems.push(`${name}MaxAvgFloorPercent: must not be above ${name}AvgPercent`);
  }
  if (settings.targetPercent >= Math.min(settings.cpuAvgPercent, settings.memoryAvgPercent)) {
    problems.push('targetPercent: must be below the CPU and memory average thresholds');
  }
  return problems;
}

/**
 * Reads a full settings object, as an admin saves it. Returns the settings or the
 * problems, one line per field, in the form the placement policy uses.
 */
export function parseScaleRecommendationSettings(
  input: unknown,
): { settings: ScaleRecommendationSettings } | { errors: string[] } {
  const parsed = scaleSettingsFields.strict().safeParse(input);
  if (!parsed.success) {
    return {
      errors: parsed.error.issues.map((issue) =>
        issue.path.length > 0 ? `${issue.path.map(String).join('.')}: ${issue.message}` : issue.message,
      ),
    };
  }
  const problems = crossFieldProblems(parsed.data);
  return problems.length > 0 ? { errors: problems } : { settings: parsed.data };
}

/**
 * Reads stored settings, keeping each valid field and taking the default for the rest,
 * so a row written by another version still loads.
 */
export function storedScaleRecommendationSettings(input: unknown): ScaleRecommendationSettings {
  const merged: Record<string, unknown> = { ...DEFAULT_SCALE_RECOMMENDATION_SETTINGS };
  if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
    for (const [key, schema] of Object.entries(scaleSettingsFields.shape)) {
      const value = (input as Record<string, unknown>)[key];
      if (schema.safeParse(value).success) merged[key] = value;
    }
  }
  const settings = merged as unknown as ScaleRecommendationSettings;
  return crossFieldProblems(settings).length > 0
    ? { ...DEFAULT_SCALE_RECOMMENDATION_SETTINGS, enabled: settings.enabled }
    : settings;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** "Add 2 shards (3 to 5)". */
export function scaleOutTitle(currentShards: number, targetShards: number): string {
  return `Add ${plural(targetShards - currentShards, 'shard')} (${currentShards} to ${targetShards})`;
}

/** "Remove 1 shard (5 to 4)". */
export function scaleInTitle(currentShards: number, targetShards: number): string {
  const removed = plural(currentShards - targetShards, 'shard');
  return `Remove ${removed} (${currentShards} to ${targetShards})`;
}

export function scaleTitle(
  direction: ScaleDirection,
  currentShards: number,
  targetShards: number,
): string {
  return direction === 'in'
    ? scaleInTitle(currentShards, targetShards)
    : scaleOutTitle(currentShards, targetShards);
}

/** The page that shows a cluster's scaling recommendation. */
export function scaleRecommendationPath(connectionId?: string): string {
  return connectionId ? `/cluster?connection=${encodeURIComponent(connectionId)}` : '/cluster';
}
