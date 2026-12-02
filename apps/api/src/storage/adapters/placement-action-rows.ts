import {
  PLACEMENT_TERMINAL_STATES,
  type PlacementAction,
  type PlacementActionPatch,
  type PlacementActionState,
  type PlacementStep,
  type PlacementStepRead,
} from '@betterdb/shared';
import {
  decodeKeysetCursor,
  encodeKeysetCursor,
  INVALID_CURSOR_MESSAGE,
} from '../../common/utils/keyset-cursor';

type ColumnKind = 'text' | 'nullableText' | 'json' | 'number' | 'nullableNumber';

type ColumnMap<T> = { [K in keyof T]-?: [column: string, kind: ColumnKind] };

export const PLACEMENT_ACTION_COLUMNS: ColumnMap<PlacementAction> = {
  id: ['id', 'text'],
  connectionId: ['connection_id', 'text'],
  clusterNodes: ['cluster_nodes', 'json'],
  kind: ['kind', 'text'],
  state: ['state', 'text'],
  modeAtCreation: ['mode_at_creation', 'text'],
  plan: ['plan', 'json'],
  settingsSnapshot: ['policy_snapshot', 'json'],
  policyVersion: ['policy_version', 'number'],
  gateDecisions: ['gate_decisions', 'json'],
  approvedBy: ['approved_by', 'json'],
  proposedBy: ['proposed_by', 'nullableText'],
  loadBefore: ['load_before', 'json'],
  loadProjected: ['load_projected', 'json'],
  loadMeasured: ['load_measured', 'json'],
  verdict: ['verdict', 'json'],
  sourceShardId: ['source_shard_id', 'text'],
  rollbackOf: ['rollback_of', 'nullableText'],
  rolledBackBy: ['rolled_back_by', 'nullableText'],
  createdAt: ['created_at', 'number'],
  approvedAt: ['approved_at', 'nullableNumber'],
  startedAt: ['started_at', 'nullableNumber'],
  endedAt: ['ended_at', 'nullableNumber'],
  verifiedAt: ['verified_at', 'nullableNumber'],
  anomalyEventIds: ['anomaly_event_ids', 'json'],
  message: ['message', 'nullableText'],
};

export const PLACEMENT_STEP_COLUMNS: ColumnMap<PlacementStep> = {
  actionId: ['action_id', 'text'],
  index: ['step_index', 'number'],
  state: ['state', 'text'],
  sourceNodeId: ['source_node_id', 'text'],
  targetNodeId: ['target_node_id', 'text'],
  targetShardId: ['target_shard_id', 'text'],
  targetAddr: ['target_addr', 'text'],
  ranges: ['ranges', 'json'],
  jobsBefore: ['jobs_before', 'json'],
  job: ['job', 'json'],
  cancelRequestedAt: ['cancel_requested_at', 'nullableNumber'],
  cancelAcceptedAt: ['cancel_accepted_at', 'nullableNumber'],
  cancelMaybeSentAt: ['cancel_maybe_sent_at', 'nullableNumber'],
  failedBeforeCancel: ['failed_before_cancel', 'json'],
  bytesEstimated: ['bytes_estimated', 'number'],
  keysMoved: ['keys_moved', 'number'],
  slotsMoved: ['slots_moved', 'number'],
  slotCpuBefore: ['slot_cpu_before', 'number'],
  sendingAt: ['sending_at', 'nullableNumber'],
  claimOrder: ['claim_order', 'nullableNumber'],
  startedAt: ['started_at', 'nullableNumber'],
  endedAt: ['ended_at', 'nullableNumber'],
};

function toColumn(kind: ColumnKind, value: unknown): unknown {
  if (kind === 'json') return value === null || value === undefined ? null : JSON.stringify(value);
  return value ?? null;
}

function fromColumn(kind: ColumnKind, value: unknown): unknown {
  if (kind === 'json') {
    if (value === null || value === undefined) return null;
    return typeof value === 'string' ? JSON.parse(value) : value;
  }
  if (kind === 'number') return Number(value);
  if (kind === 'nullableNumber')
    return value === null || value === undefined ? null : Number(value);
  if (kind === 'nullableText') return value ?? null;
  return value;
}

export function placementColumns<T extends object>(
  map: ColumnMap<T>,
  values: Partial<T>,
  skip: readonly (keyof T)[] = [],
): { columns: string[]; params: unknown[] } {
  const columns: string[] = [];
  const params: unknown[] = [];
  for (const key of Object.keys(values) as (keyof T)[]) {
    const entry = map[key];
    if (!entry || values[key] === undefined || skip.includes(key)) continue;
    columns.push(entry[0]);
    params.push(toColumn(entry[1], values[key]));
  }
  return { columns, params };
}

export function placementFromRow<T extends object>(
  map: ColumnMap<T>,
  row: Record<string, unknown>,
): T {
  const value = {} as Record<keyof T, unknown>;
  for (const key of Object.keys(map) as (keyof T)[]) {
    const [column, kind] = map[key];
    value[key] = fromColumn(kind, row[column]);
  }
  return value as T;
}

export function placementStepReadOf(row: Record<string, unknown>): PlacementStepRead {
  return {
    ...placementFromRow(PLACEMENT_STEP_COLUMNS, row),
    sourceShardId: String(row.action_source_shard_id),
  };
}

export function assertPlacementSteps(
  action: Pick<PlacementAction, 'id' | 'clusterNodes'>,
  steps: readonly Pick<PlacementStep, 'actionId' | 'index' | 'sourceNodeId' | 'targetNodeId'>[],
): void {
  const seen = new Set<number>();
  const locked = new Set(action.clusterNodes);
  for (const step of steps) {
    if (step.actionId !== action.id) {
      throw new Error(
        `Placement step ${step.index} belongs to action ${step.actionId}, not ${action.id}`,
      );
    }
    const unlocked = [step.sourceNodeId, step.targetNodeId].find((nodeId) => !locked.has(nodeId));
    if (unlocked !== undefined) {
      throw new Error(
        `Placement step ${step.index} of action ${action.id} moves through ${unlocked}, which the action does not lock`,
      );
    }
    if (seen.has(step.index)) {
      throw new Error(`Placement action ${action.id} has step ${step.index} twice`);
    }
    seen.add(step.index);
  }
}

export function placementEndStamp(
  patch: Pick<PlacementActionPatch, 'state' | 'endedAt'>,
  now: number,
): number | null {
  return PLACEMENT_TERMINAL_STATES.includes(patch.state) && patch.endedAt == null ? now : null;
}

export function placementPatchColumns(
  patch: PlacementActionPatch,
  now: number,
): { columns: string[]; params: unknown[]; endStamp: number | null } {
  const endStamp = placementEndStamp(patch, now);
  const skip: (keyof PlacementAction)[] = ['id', 'connectionId'];
  if (endStamp !== null) skip.push('endedAt');
  return { ...placementColumns(PLACEMENT_ACTION_COLUMNS, patch, skip), endStamp };
}

export function placementPageLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return 50;
  return Math.min(Math.max(Math.floor(limit), 1), 200);
}

export function placementCursor(action: Pick<PlacementAction, 'createdAt' | 'id'>): string {
  return encodeKeysetCursor(action.createdAt, action.id);
}

export class PlacementCursorInvalid extends Error {}

export function parsePlacementCursor(cursor: string): { createdAt: number; id: string } {
  const decoded = decodeKeysetCursor(cursor);
  if (!decoded) throw new PlacementCursorInvalid(INVALID_CURSOR_MESSAGE);
  return { createdAt: decoded.at, id: decoded.id };
}

export class PlacementLockTaken extends Error {}

const PLACEMENT_LOCKING_STATES: readonly PlacementActionState[] = [
  'running',
  'verifying',
  'rolling_back',
  'aborted_pending',
];

export function placementActionToCreate(action: PlacementAction, now: number): PlacementAction {
  if (PLACEMENT_LOCKING_STATES.includes(action.state)) {
    throw new Error(
      `Placement action ${action.id} cannot be created ${action.state}: only starting it takes its node locks`,
    );
  }
  const endStamp = placementEndStamp(action, now);
  return endStamp === null ? { ...action } : { ...action, endedAt: endStamp };
}

export function holdsPlacementLocks(state: unknown): boolean {
  return PLACEMENT_LOCKING_STATES.some((each) => each === state);
}

export function assertPlacementMove(
  id: string,
  from: readonly PlacementActionState[],
  state: PlacementActionState,
): void {
  if (PLACEMENT_TERMINAL_STATES.includes(state)) return;
  if (!PLACEMENT_LOCKING_STATES.includes(state)) {
    const locking = from.find((each) => PLACEMENT_LOCKING_STATES.includes(each));
    if (locking !== undefined) {
      throw new Error(
        `Placement action ${id} cannot move from ${locking} to ${state}: it would keep its node locks open`,
      );
    }
    return;
  }
  if (state === 'running') return;
  const unlocked = from.find((each) => !PLACEMENT_LOCKING_STATES.includes(each));
  if (unlocked !== undefined) {
    throw new Error(
      `Placement action ${id} cannot move from ${unlocked} to ${state}: only starting it takes its node locks`,
    );
  }
}

export function placementNodesToLock(action: Pick<PlacementAction, 'clusterNodes'>): string[] {
  const nodeIds = [...new Set(action.clusterNodes)].sort();
  if (nodeIds.length === 0) throw new PlacementLockTaken();
  return nodeIds;
}

export function lostPlacementStart(error: unknown, state: PlacementActionState): boolean {
  if (error instanceof PlacementLockTaken) return true;
  const code = (error as { code?: unknown } | null)?.code;
  return (
    state === 'running' &&
    typeof code === 'string' &&
    (code === '40P01' || code.startsWith('SQLITE_BUSY'))
  );
}
