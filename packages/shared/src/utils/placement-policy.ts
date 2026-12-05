import { z } from 'zod';
import {
  DEFAULT_PLACEMENT_SETTINGS,
  PLACEMENT_MODE_CHANGE_REASONS,
  PLACEMENT_RESOLVE_RATIO_CAP,
  defaultPlacementSettings,
  type PlacementAutoDrop,
  type PlacementAutoOptIn,
  type PlacementMode,
  type PlacementModeChangeReason,
  type PlacementMaintenanceWindow,
  type PlacementPolicyInvalid,
  type PlacementSettings,
} from '../types/placement.types';
import { primaryIdOf } from './cluster-node-state';

const CLUSTER_SLOTS = 16384;
const MINUTES_PER_DAY = 24 * 60;

const share = z.number().gt(0).lte(1);

export const placementMaintenanceWindowSchema = z.object({
  days: z.array(z.number().int().min(0).max(6)).min(1),
  start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be HH:MM in UTC'),
  durationMinutes: z.number().int().min(1).max(MINUTES_PER_DAY),
});

const placementSettingsFields = z.object({
  triggerRatio: z.number().gt(1).lte(100),
  maxCpuShare: share.nullable(),
  maxNetworkShare: share.nullable(),
  nodeCpuLimitUsecPerSecond: z.number().int().min(1),
  resolveRatio: z.number().gte(1),
  sustainMinutes: z.number().int().min(1).max(MINUTES_PER_DAY),
  slotCooldownDays: z.number().int().min(0).max(365),
  noReturnDays: z.number().int().min(0).max(365),
  maxMigrationsPerHour: z.number().int().min(0).max(60),
  maxBytesPerHour: z.number().int().min(0),
  maintenanceWindows: z.array(placementMaintenanceWindowSchema),
  excludedShardIds: z.array(z.string().min(1)),
  excludedSlots: z.array(
    z
      .number()
      .int()
      .min(0)
      .max(CLUSTER_SLOTS - 1),
  ),
  abortLatencyMs: z.number().int().min(1).max(60_000),
  verifyMinutes: z.number().int().min(1).max(MINUTES_PER_DAY),
  verifyTolerance: share,
  autoRollback: z.boolean(),
});

function ratioProblem(triggerRatio: number, resolveRatio: number): string | null {
  if (resolveRatio >= triggerRatio) return 'must be below triggerRatio';
  if (resolveRatio >= PLACEMENT_RESOLVE_RATIO_CAP) {
    return `must be below ${PLACEMENT_RESOLVE_RATIO_CAP}, the ratio at which a hot shard event closes`;
  }
  return null;
}

export const placementSettingsSchema = placementSettingsFields.superRefine((settings, context) => {
  const problem = ratioProblem(settings.triggerRatio, settings.resolveRatio);
  if (problem) context.addIssue({ code: 'custom', path: ['resolveRatio'], message: problem });
});

export type PlacementSettingsResult =
  | { ok: true; settings: PlacementSettings }
  | { ok: false; errors: string[] };

function messagesOf(issues: readonly z.core.$ZodIssue[], prefix: string[] = []): string[] {
  return issues.map((issue) => {
    const path = [...prefix, ...issue.path.map(String)];
    return path.length > 0 ? `${path.join('.')}: ${issue.message}` : issue.message;
  });
}

function ratioProblems(input: unknown): string[] {
  if (input === null || typeof input !== 'object') return [];
  const fields = input as Record<string, unknown>;
  const trigger = placementSettingsFields.shape.triggerRatio.safeParse(fields.triggerRatio);
  const resolve = placementSettingsFields.shape.resolveRatio.safeParse(fields.resolveRatio);
  if (!trigger.success || !resolve.success) return [];
  const problem = ratioProblem(trigger.data, resolve.data);
  return problem ? [`resolveRatio: ${problem}`] : [];
}

export function validatePlacementSettings(input: unknown): PlacementSettingsResult {
  const parsed = placementSettingsSchema.safeParse(input);
  if (parsed.success) return { ok: true, settings: parsed.data };
  const errors = messagesOf(parsed.error.issues);
  const ratio = ratioProblems(input).filter((problem) => !errors.includes(problem));
  return { ok: false, errors: [...errors, ...ratio] };
}

export interface StoredPlacementSettings {
  settings: PlacementSettings;
  invalid: PlacementPolicyInvalid | null;
}

const EXCLUSION_FIELDS: readonly string[] = ['excludedShardIds', 'excludedSlots'];

function unreadable(problem: string): StoredPlacementSettings {
  return {
    settings: defaultPlacementSettings(),
    invalid: { problems: [problem], exclusionsReadable: false },
  };
}

export function readStoredPlacementSettings(stored: unknown): StoredPlacementSettings {
  if (stored === null || stored === undefined) {
    return { settings: defaultPlacementSettings(), invalid: null };
  }
  let document: unknown = stored;
  if (typeof stored === 'string') {
    try {
      document = JSON.parse(stored);
    } catch {
      return unreadable('the stored policy is not JSON');
    }
  }
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    return unreadable('the stored policy is not an object');
  }
  const fields = document as Record<string, unknown>;
  const settings = defaultPlacementSettings() as unknown as Record<string, unknown>;
  const problems: string[] = [];
  let exclusionsReadable = true;
  for (const [field, schema] of Object.entries(placementSettingsFields.shape)) {
    if (!(field in fields)) continue;
    const parsed = schema.safeParse(fields[field]);
    if (parsed.success) {
      settings[field] = parsed.data;
      continue;
    }
    problems.push(...messagesOf(parsed.error.issues, [field]));
    if (EXCLUSION_FIELDS.includes(field)) exclusionsReadable = false;
  }
  const checked = validatePlacementSettings(settings);
  if (!checked.ok) {
    problems.push(...checked.errors);
    settings.triggerRatio = DEFAULT_PLACEMENT_SETTINGS.triggerRatio;
    settings.resolveRatio = DEFAULT_PLACEMENT_SETTINGS.resolveRatio;
  }
  return {
    settings: settings as unknown as PlacementSettings,
    invalid: problems.length > 0 ? { problems, exclusionsReadable } : null,
  };
}

export function excludedPrimaryIds(
  excludedNodeIds: readonly string[],
  nodes: ReadonlyArray<{ id: string; master: string }>,
): string[] {
  const excluded = new Set(excludedNodeIds);
  for (const node of nodes) {
    if (!excludedNodeIds.includes(node.id)) continue;
    excluded.add(primaryIdOf(node));
  }
  return [...excluded];
}

export function excludedShardNodeIds(
  excludedNodeIds: readonly string[],
  nodes: ReadonlyArray<{ id: string; master: string }>,
): string[] {
  const excluded = new Set(excludedNodeIds);
  for (const id of excludedNodeIds) {
    const node = nodes.find((each) => each.id === id);
    if (!node) continue;
    const primary = primaryIdOf(node);
    for (const each of nodes) if (primaryIdOf(each) === primary) excluded.add(each.id);
  }
  return [...excluded];
}

export function placementAutoFieldsOf(
  optIn: PlacementAutoOptIn | null | undefined,
  drop: PlacementAutoDrop | null | undefined,
): { autoOptIn?: PlacementAutoOptIn; autoDrop?: PlacementAutoDrop } {
  return {
    ...(optIn ? { autoOptIn: structuredClone(optIn) } : {}),
    ...(drop ? { autoDrop: structuredClone(drop) } : {}),
  };
}

export function readStoredPlacementMode(
  mode: PlacementMode,
  optIn: PlacementAutoOptIn | null,
): PlacementMode {
  return mode === 'auto' && optIn === null ? 'approve' : mode;
}

export function readStoredAutoOptIn(stored: unknown): PlacementAutoOptIn | null {
  let parsed: unknown = stored;
  if (typeof stored === 'string') {
    try {
      parsed = JSON.parse(stored);
    } catch {
      return null;
    }
  }
  const value = parsed as Partial<PlacementAutoOptIn> | null;
  if (
    typeof value?.userId !== 'string' ||
    (value.email !== null && typeof value.email !== 'string') ||
    typeof value.at !== 'number' ||
    typeof value.policyVersion !== 'number' ||
    typeof value.host !== 'string' ||
    typeof value.port !== 'number'
  ) {
    return null;
  }
  const { userId, email, at, policyVersion, host, port } = value;
  return { userId, email, at, policyVersion, host, port };
}

export function readStoredAutoDrop(stored: unknown): PlacementAutoDrop | null {
  let parsed: unknown = stored;
  if (typeof stored === 'string') {
    try {
      parsed = JSON.parse(stored);
    } catch {
      return null;
    }
  }
  const value = parsed as Partial<PlacementAutoDrop> | null;
  if (
    !PLACEMENT_MODE_CHANGE_REASONS.includes(value?.reason as PlacementModeChangeReason) ||
    typeof value?.detail !== 'string' ||
    typeof value.at !== 'number'
  ) {
    return null;
  }
  return { reason: value.reason as PlacementModeChangeReason, detail: value.detail, at: value.at };
}

export function autoBudgetOf(
  settings: Pick<PlacementSettings, 'maxMigrationsPerHour' | 'maxBytesPerHour'>,
): { maxMigrationsPerHour: number; maxBytesPerHour: number } {
  const half = (limit: number) => (limit === 0 ? 0 : Math.max(1, Math.floor(limit / 2)));
  return {
    maxMigrationsPerHour: half(settings.maxMigrationsPerHour),
    maxBytesPerHour: half(settings.maxBytesPerHour),
  };
}

const MINUTES_PER_WEEK = 7 * MINUTES_PER_DAY;

type LooseningRule<K extends keyof PlacementSettings> = (
  before: PlacementSettings[K],
  after: PlacementSettings[K],
) => boolean;

const lowered: LooseningRule<keyof PlacementSettings> = (before, after) =>
  (after as number) < (before as number);
const raised: LooseningRule<keyof PlacementSettings> = (before, after) =>
  (after as number) > (before as number);
const entryRemoved: LooseningRule<keyof PlacementSettings> = (before, after) => {
  const kept = new Set<unknown>(after as unknown[]);
  return (before as unknown[]).some((entry) => !kept.has(entry));
};

export function windowStartMinute(window: Pick<PlacementMaintenanceWindow, 'start'>): number {
  const [hours, minutes] = window.start.split(':').map(Number);
  return hours * 60 + minutes;
}

type WeekSpan = [number, number];

function spansCovered(windows: readonly PlacementMaintenanceWindow[]): WeekSpan[] {
  const spans: WeekSpan[] = [];
  for (const window of windows) {
    const length = Math.min(window.durationMinutes, MINUTES_PER_WEEK);
    for (const day of window.days) {
      const start = (day * MINUTES_PER_DAY + windowStartMinute(window)) % MINUTES_PER_WEEK;
      const end = start + length;
      if (end <= MINUTES_PER_WEEK) spans.push([start, end]);
      else spans.push([start, MINUTES_PER_WEEK], [0, end - MINUTES_PER_WEEK]);
    }
  }
  spans.sort((a, b) => a[0] - b[0]);
  const merged: WeekSpan[] = [];
  for (const [start, end] of spans) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

const windowsWidened: LooseningRule<'maintenanceWindows'> = (before, after) => {
  if (before.length === 0) return false;
  const allowed = spansCovered(before);
  if (after.length === 0) {
    return allowed.reduce((total, [start, end]) => total + end - start, 0) < MINUTES_PER_WEEK;
  }
  return spansCovered(after).some(
    ([start, end]) => !allowed.some(([from, to]) => from <= start && end <= to),
  );
};

const LOOSENING_RULES: { [K in keyof PlacementSettings]: LooseningRule<K> | null } = {
  triggerRatio: lowered,
  maxCpuShare: (before, after) => after !== null && (before === null || after < before),
  maxNetworkShare: null,
  nodeCpuLimitUsecPerSecond: raised,
  resolveRatio: raised,
  sustainMinutes: lowered,
  slotCooldownDays: lowered,
  noReturnDays: lowered,
  maxMigrationsPerHour: raised,
  maxBytesPerHour: raised,
  maintenanceWindows: windowsWidened,
  excludedShardIds: entryRemoved,
  excludedSlots: entryRemoved,
  abortLatencyMs: raised,
  verifyMinutes: lowered,
  verifyTolerance: lowered,
  autoRollback: (before, after) => before && !after,
};

export function placementLoosens(
  before: PlacementSettings,
  after: PlacementSettings,
): (keyof PlacementSettings)[] {
  return (Object.keys(LOOSENING_RULES) as (keyof PlacementSettings)[]).filter((field) => {
    const rule = LOOSENING_RULES[field] as LooseningRule<typeof field> | null;
    return rule !== null && rule(before[field], after[field]);
  });
}
