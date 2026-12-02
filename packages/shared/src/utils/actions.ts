import { z } from 'zod';
import type {
  ActionPayload,
  ActionResult,
  ConfigSetPayload,
  MigrationCancelPayload,
  NativeActionKind,
} from '../types/actions.types';

const SlotRangeSchema = z.tuple([z.number().int().min(0), z.number().int().min(0)]);

export const MigrationCancelPayloadSchema = z.object({
  sourceNodeId: z.string().min(1),
  sourceAddress: z.string(),
  jobNames: z.array(z.string().min(1)).min(1),
  slotRanges: z.array(SlotRangeSchema),
});

export const ConfigSetPayloadSchema = z.object({
  hazardId: z.string(),
  parameter: z.string().min(1),
  target: z.string(),
  persist: z.boolean(),
  nodes: z.array(
    z.object({
      nodeId: z.string().min(1),
      address: z.string(),
      current: z.string().nullable(),
    }),
  ),
  targets: z.record(z.string(), z.string()).optional(),
});

export const ActionNodeResultSchema = z.object({
  nodeId: z.string(),
  address: z.string(),
  status: z.enum(['done', 'skipped', 'failed', 'not_sent', 'maybe_sent']),
  message: z.string().nullable(),
  before: z.string().nullable(),
  after: z.string().nullable(),
  at: z.number(),
});

export const ActionResultSchema = z.object({
  nodes: z.array(ActionNodeResultSchema),
  verified: z.boolean(),
  warnings: z.array(z.string()),
});

export function parseActionPayload(kind: NativeActionKind, value: unknown): ActionPayload {
  if (kind === 'migration_cancel') {
    return MigrationCancelPayloadSchema.parse(value) as MigrationCancelPayload;
  }
  return ConfigSetPayloadSchema.parse(value) as ConfigSetPayload;
}

export function parseActionResult(value: unknown): ActionResult | null {
  if (value === null || value === undefined) return null;
  return ActionResultSchema.parse(value) as ActionResult;
}
