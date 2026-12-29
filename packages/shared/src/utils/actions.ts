import { z } from 'zod';
import type {
  Action,
  ActionNodeResult,
  ActionPayload,
  ActionResult,
  BgsaveRetryPayload,
  ConfigSetPayload,
  ConfigTunePayload,
  MigrationCancelPayload,
  NativeActionKind,
  NodeForgetPayload,
  PrimaryDemotePayload,
  SlotStateResetPayload,
} from '../types/actions.types';
import type { OperatorConfigPayload } from '../types/operator-drift.types';

const SlotRangeSchema = z.tuple([z.number().int().min(0), z.number().int().min(0)]);

export const MigrationCancelPayloadSchema = z.object({
  sourceNodeId: z.string().min(1),
  sourceAddress: z.string(),
  jobNames: z.array(z.string().min(1)).min(1),
  slotRanges: z.array(SlotRangeSchema),
});

export const ConfigSetPayloadSchema = z.object({
  source: z.enum(['hazard', 'drift']).default('hazard'),
  hazardId: z.string().optional(),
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
  agreeing: z.array(z.object({ nodeId: z.string().min(1), address: z.string() })).optional(),
  targets: z.record(z.string(), z.string()).optional(),
  undoneWritten: z.record(z.string(), z.boolean()).optional(),
});

export const ConfigTunePayloadSchema = z.object({
  tuneId: z.enum(['cob_replica', 'commandlog_reply', 'maxclients', 'repl_backlog', 'activedefrag']),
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
  evidence: z.record(z.string(), z.number()),
  targets: z.record(z.string(), z.string()).optional(),
  undoneWritten: z.record(z.string(), z.boolean()).optional(),
});

export const NodeForgetPayloadSchema = z.object({
  ghostId: z.string().min(1),
  ghostIds: z.array(z.string().min(1)),
  endpoint: z.string(),
  liveId: z.string(),
  nodes: z.array(z.object({ nodeId: z.string().min(1), address: z.string() })),
});

export const SlotStateResetPayloadSchema = z.object({
  replicaId: z.string().min(1),
  replicaAddress: z.string(),
  primaryId: z.string().min(1),
  primaryAddress: z.string(),
  slots: z.array(z.number().int().min(0)),
});

export const PrimaryDemotePayloadSchema = z.object({
  nodeId: z.string().min(1),
  address: z.string(),
  ownerId: z.string().min(1),
  ownerAddress: z.string(),
  shardId: z.string(),
  nodeEpoch: z.number().int(),
  ownerEpoch: z.number().int(),
});

export const BgsaveRetryPayloadSchema = z.object({
  address: z.string().min(1),
  runId: z.string().min(1),
  since: z.number().int(),
  lastSaveAt: z.number().int(),
  attempt: z.number().int().min(1),
  primaryAddress: z.string().min(1).optional(),
  follows: z.string().min(1).optional(),
});

export const OperatorConfigPayloadSchema = z.object({
  operator: z.literal('hyperspike'),
  mode: z.enum(['add_to_cr', 'revert_node']),
  namespace: z.string().min(1),
  name: z.string().min(1),
  directive: z.string().min(1),
  value: z.string().nullable(),
  candidates: z.array(
    z.object({ value: z.string(), extraConfigAfter: z.string(), diff: z.string() }),
  ),
  expected: z.string(),
  drift: z.array(
    z.object({ pod: z.string(), nodeId: z.string(), address: z.string(), live: z.string() }),
  ),
  nodes: z.array(z.object({ nodeId: z.string().min(1), address: z.string() })),
  applies: z.enum(['live', 'restart', 'may_restart']),
  operatorVersion: z.string().nullable(),
  extraConfigBefore: z.string().nullable(),
  previous: z.string().nullable(),
  reconciledBy: z.string().nullable(),
  patchAnyway: z.boolean(),
  rollbackFrom: z.string().optional(),
});

export const ActionNodeResultSchema = z.object({
  nodeId: z.string(),
  address: z.string(),
  status: z.enum(['done', 'skipped', 'failed', 'not_sent', 'maybe_sent']),
  message: z.string().nullable(),
  before: z.string().nullable(),
  after: z.string().nullable(),
  at: z.number(),
  written: z.boolean().optional(),
});

export const ActionResultSchema = z.object({
  nodes: z.array(ActionNodeResultSchema),
  verified: z.boolean(),
  warnings: z.array(z.string()),
  operatorPatch: z
    .object({
      resourceVersionBefore: z.string(),
      resourceVersionAfter: z.string().nullable(),
      generation: z.number().nullable(),
      diff: z.string(),
    })
    .optional(),
});

export function parseActionPayload(kind: NativeActionKind, value: unknown): ActionPayload {
  if (kind === 'migration_cancel') {
    return MigrationCancelPayloadSchema.parse(value) as MigrationCancelPayload;
  }
  if (kind === 'node_forget') return NodeForgetPayloadSchema.parse(value) as NodeForgetPayload;
  if (kind === 'config_tune') return ConfigTunePayloadSchema.parse(value) as ConfigTunePayload;
  if (kind === 'slot_state_reset') {
    return SlotStateResetPayloadSchema.parse(value) as SlotStateResetPayload;
  }
  if (kind === 'primary_demote') {
    return PrimaryDemotePayloadSchema.parse(value) as PrimaryDemotePayload;
  }
  if (kind === 'bgsave_retry') {
    return BgsaveRetryPayloadSchema.parse(value) as BgsaveRetryPayload;
  }
  if (kind === 'operator_config') {
    return OperatorConfigPayloadSchema.parse(value) as OperatorConfigPayload;
  }
  return ConfigSetPayloadSchema.parse(value) as ConfigSetPayload;
}

export function parseActionResult(value: unknown): ActionResult | null {
  if (value === null || value === undefined) return null;
  return ActionResultSchema.parse(value) as ActionResult;
}

// A node an action changed, or may have. A command that was sent and got no answer, or whose
// new value could not be read back, is recorded with no value after. A failed node whose
// value after differs from the one before was changed, to a value the action did not expect.
export function actionNodeMayHaveChanged(node: ActionNodeResult): boolean {
  if (node.before === null) return false;
  if (node.status === 'done') return true;
  if (node.status === 'maybe_sent') return node.after === null;
  return node.status === 'failed' && node.after !== node.before;
}

// The nodes a revert of a config action sets back, each to its `before` value. Any config
// kind's payload names its target, and per-node targets when it has them.
export function configRevertNodes(action: Pick<Action, 'payload' | 'result'>): ActionNodeResult[] {
  const payload = action.payload as { target: string; targets?: Record<string, string> };
  return (action.result?.nodes ?? []).filter(
    (node) =>
      actionNodeMayHaveChanged(node) &&
      node.before !== (payload.targets?.[node.nodeId] ?? payload.target),
  );
}
