import { Logger } from '@nestjs/common';
import {
  ACTION_ID_PREFIX,
  ACTION_OPEN_STATES,
  ACTION_TERMINAL_STATES,
  parseActionPayload,
  parseActionResult,
  type Action,
  type ActionIgnore,
  type ActionModeRecord,
  type ActionPatch,
  type ActionState,
} from '@betterdb/shared';
import {
  decodeKeysetCursor,
  encodeKeysetCursor,
  INVALID_CURSOR_MESSAGE,
} from '../../common/utils/keyset-cursor';

export const ACTIONS_DDL = `
  CREATE TABLE IF NOT EXISTS action_modes (
    connection_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    mode TEXT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (connection_id, kind)
  );

  CREATE TABLE IF NOT EXISTS actions (
    id TEXT PRIMARY KEY,
    connection_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    state TEXT NOT NULL,
    mode_at_creation TEXT NOT NULL,
    finding_key TEXT NOT NULL,
    title TEXT NOT NULL,
    reason TEXT NOT NULL,
    node_ids TEXT NOT NULL,
    commands TEXT NOT NULL,
    payload TEXT NOT NULL,
    gate_decisions TEXT NOT NULL,
    proposed_by TEXT NOT NULL,
    approved_by TEXT,
    rejected_reason TEXT,
    result TEXT,
    revert_of TEXT,
    reverted_by TEXT,
    created_at BIGINT NOT NULL,
    approved_at BIGINT,
    started_at BIGINT,
    ended_at BIGINT,
    expires_at BIGINT NOT NULL,
    message TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_actions_connection ON actions(connection_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_actions_state ON actions(state);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_actions_open_finding
    ON actions(connection_id, kind, finding_key)
    WHERE state IN ('proposed', 'approved', 'running');

  CREATE TABLE IF NOT EXISTS action_ignores (
    connection_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    ignore_key TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    created_by TEXT,
    PRIMARY KEY (connection_id, kind, ignore_key)
  );
`;

// Columns added after the tables above; each adapter adds the ones an older database lacks.
export const ACTION_MODES_ADDED_COLUMNS: ReadonlyArray<[string, string]> = [
  ['auto_opt_in_at', 'BIGINT'],
  ['auto_opt_in_user', 'TEXT'],
  ['auto_opt_in_email', 'TEXT'],
  ['auto_drop_reason', 'TEXT'],
  ['auto_drop_detail', 'TEXT'],
  ['auto_drop_at', 'BIGINT'],
  ['auto_opt_in_host', 'TEXT'],
  ['auto_opt_in_port', 'INTEGER'],
];
export const ACTIONS_ADDED_COLUMNS: ReadonlyArray<[string, string]> = [['started_by', 'TEXT']];

const ACTION_MODE_SELECT = `SELECT kind, mode, updated_at, auto_opt_in_at, auto_opt_in_user, auto_opt_in_email,
  auto_opt_in_host, auto_opt_in_port, auto_drop_reason, auto_drop_detail, auto_drop_at FROM action_modes`;
export const ACTION_MODES_OF_CONNECTION = (param: string) =>
  `${ACTION_MODE_SELECT} WHERE connection_id = ${param} ORDER BY kind`;

const nullableNumber = (value: unknown) =>
  value === null || value === undefined ? null : Number(value);

export function actionModeFromRow(row: Record<string, unknown>): ActionModeRecord {
  const optInAt = nullableNumber(row.auto_opt_in_at);
  const optInPort = nullableNumber(row.auto_opt_in_port);
  const optInHost = row.auto_opt_in_host;
  const dropAt = nullableNumber(row.auto_drop_at);
  const dropReason = row.auto_drop_reason;
  return {
    kind: String(row.kind),
    mode: String(row.mode) as ActionModeRecord['mode'],
    updatedAt: Number(row.updated_at),
    // An opt-in stored without the address it was made for reads as none, as for slot moves:
    // the kind waits in Approve until an admin turns Auto on again.
    autoOptIn:
      optInAt === null || optInPort === null || typeof optInHost !== 'string'
        ? null
        : {
            at: optInAt,
            userId: String(row.auto_opt_in_user ?? ''),
            email:
              row.auto_opt_in_email === null || row.auto_opt_in_email === undefined
                ? null
                : String(row.auto_opt_in_email),
            host: optInHost,
            port: optInPort,
          },
    autoDrop:
      dropAt === null || (dropReason !== 'circuit_breaker' && dropReason !== 'unsupported')
        ? null
        : { reason: dropReason, detail: String(row.auto_drop_detail ?? ''), at: dropAt },
  };
}

export function actionIgnoreFromRow(row: Record<string, unknown>): ActionIgnore {
  return {
    connectionId: String(row.connection_id),
    kind: String(row.kind) as ActionIgnore['kind'],
    key: String(row.ignore_key),
    createdAt: Number(row.created_at),
    createdBy:
      row.created_by === null || row.created_by === undefined ? null : String(row.created_by),
  };
}

type ColumnKind = 'text' | 'nullableText' | 'json' | 'number' | 'nullableNumber';

type ColumnMap<T> = { [K in keyof T]-?: [column: string, kind: ColumnKind] };

export const ACTION_COLUMNS: ColumnMap<Action> = {
  id: ['id', 'text'],
  connectionId: ['connection_id', 'text'],
  kind: ['kind', 'text'],
  state: ['state', 'text'],
  modeAtCreation: ['mode_at_creation', 'text'],
  findingKey: ['finding_key', 'text'],
  title: ['title', 'text'],
  reason: ['reason', 'text'],
  nodeIds: ['node_ids', 'json'],
  commands: ['commands', 'json'],
  payload: ['payload', 'json'],
  gateDecisions: ['gate_decisions', 'json'],
  proposedBy: ['proposed_by', 'text'],
  approvedBy: ['approved_by', 'json'],
  rejectedReason: ['rejected_reason', 'nullableText'],
  result: ['result', 'json'],
  revertOf: ['revert_of', 'nullableText'],
  revertedBy: ['reverted_by', 'nullableText'],
  createdAt: ['created_at', 'number'],
  approvedAt: ['approved_at', 'nullableNumber'],
  startedAt: ['started_at', 'nullableNumber'],
  endedAt: ['ended_at', 'nullableNumber'],
  expiresAt: ['expires_at', 'number'],
  message: ['message', 'nullableText'],
  startedBy: ['started_by', 'nullableText'],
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

export function actionColumns(
  values: Partial<Action>,
  skip: readonly (keyof Action)[] = [],
): { columns: string[]; params: unknown[] } {
  const columns: string[] = [];
  const params: unknown[] = [];
  for (const key of Object.keys(values) as (keyof Action)[]) {
    const entry = ACTION_COLUMNS[key];
    if (!entry || values[key] === undefined || skip.includes(key)) continue;
    columns.push(entry[0]);
    params.push(toColumn(entry[1], values[key]));
  }
  return { columns, params };
}

export function actionFromRow(row: Record<string, unknown>): Action {
  const value = {} as Record<keyof Action, unknown>;
  for (const key of Object.keys(ACTION_COLUMNS) as (keyof Action)[]) {
    const [column, kind] = ACTION_COLUMNS[key];
    value[key] = fromColumn(kind, row[column]);
  }
  // Actions stored before Auto have no starter.
  if (value.startedBy === null) delete value.startedBy;
  const action = value as Action;
  if (
    !Array.isArray(action.nodeIds) ||
    action.nodeIds.some((nodeId) => typeof nodeId !== 'string' || nodeId === '')
  ) {
    throw new Error(`Action ${String(action.id)} has no readable list of node ids`);
  }
  return {
    ...action,
    payload: parseActionPayload(action.kind, action.payload),
    result: parseActionResult(action.result),
  };
}

const unreadable = new Set<string>();
const rowLogger = new Logger('ActionRows');

// A list must survive a row this version cannot read (an older payload, a hand edit):
// the row is left out and reported once, and the others are returned.
export function actionsFromRows(rows: readonly Record<string, unknown>[]): Action[] {
  return rows.flatMap((row) => {
    try {
      return [actionFromRow(row)];
    } catch (err) {
      const id = String(row.id);
      if (!unreadable.has(id)) {
        unreadable.add(id);
        rowLogger.warn(
          `Skipping action ${id}, which could not be read: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return [];
    }
  });
}

export const ACTION_UNREADABLE_MESSAGE =
  'The stored data of this action could not be read, so it was ended.';
export const ACTION_UNREADABLE_GRACE_MS = 15 * 60_000;

const unreadableSince = new Map<string, { state: ActionState; since: number }>();

export function actionRowReadable(row: Record<string, unknown>): boolean {
  try {
    actionFromRow(row);
    return true;
  } catch {
    return false;
  }
}

export interface UnreadableAction {
  id: string;
  end: 'failed' | 'expired';
}

// Open rows this process cannot read would otherwise stay open for good: nothing that lists
// actions sees them, so a running one keeps its node locks. They are ended, but carefully,
// because another API version sharing the database may read and run them fine:
//  - a running row only after it has been running and unreadable here for 15 minutes;
//  - a proposed or approved row only once its own expiry time has passed.
export function unreadableActionsToEnd(
  rows: readonly Record<string, unknown>[],
  now: number,
): UnreadableAction[] {
  const found: UnreadableAction[] = [];
  for (const row of rows) {
    const id = String(row.id);
    const state = String(row.state) as ActionState;
    if (!isActionOpen(state) || actionRowReadable(row)) {
      unreadableSince.delete(id);
      continue;
    }
    // The grace of a running row counts from when it was first seen running: a row that sat
    // unreadable as a proposal and was then started elsewhere has only just begun.
    const seen = unreadableSince.get(id);
    const since = seen && seen.state === state ? seen.since : now;
    unreadableSince.set(id, { state, since });
    if (state === 'running') {
      if (now - since >= ACTION_UNREADABLE_GRACE_MS) found.push({ id, end: 'failed' });
    } else if (Number(row.expires_at) < now) {
      found.push({ id, end: 'expired' });
    }
  }
  return found;
}

export function actionRowCursor(row: Record<string, unknown>): string {
  return actionCursor({ createdAt: Number(row.created_at), id: String(row.id) });
}

// approved -> rejected is an admin cancelling an approved action before it runs.
const LEGAL_MOVES: Readonly<Record<ActionState, readonly ActionState[]>> = {
  proposed: ['approved', 'rejected', 'expired'],
  approved: ['running', 'blocked', 'expired', 'rejected'],
  running: ['succeeded', 'failed'],
  succeeded: [],
  failed: [],
  rejected: [],
  expired: [],
  blocked: [],
};

export function assertActionMove(
  id: string,
  from: readonly ActionState[],
  state: ActionState,
): void {
  const illegal = from.find((each) => each !== state && !LEGAL_MOVES[each].includes(state));
  if (illegal !== undefined) {
    throw new Error(`Action ${id} cannot move from ${illegal} to ${state}`);
  }
}

export function assertNewAction(action: Action): void {
  if (!action.id.startsWith(ACTION_ID_PREFIX)) {
    throw new Error(`Action id ${action.id} must start with ${ACTION_ID_PREFIX}`);
  }
  if (action.state !== 'proposed') {
    throw new Error(`Action ${action.id} must be created proposed, not ${action.state}`);
  }
}

export function actionEndStamp(state: ActionState, now: number): number | null {
  return ACTION_TERMINAL_STATES.includes(state) ? now : null;
}

export function actionPatchColumns(
  patch: ActionPatch,
  now: number,
): { columns: string[]; params: unknown[]; endStamp: number | null } {
  const endStamp = patch.endedAt == null ? actionEndStamp(patch.state, now) : null;
  const skip: (keyof Action)[] = ['id', 'connectionId', 'kind', 'findingKey'];
  if (endStamp !== null) skip.push('endedAt');
  return { ...actionColumns(patch as Partial<Action>, skip), endStamp };
}

export function isActionOpen(state: ActionState): boolean {
  return ACTION_OPEN_STATES.includes(state);
}

export function actionNodesToLock(action: Pick<Action, 'nodeIds'>): string[] {
  const nodeIds = [...new Set(action.nodeIds)].sort();
  if (nodeIds.length === 0) throw new ActionLockTaken();
  return nodeIds;
}

export function actionPageLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return 50;
  return Math.min(Math.max(Math.floor(limit), 1), 200);
}

export function actionCursor(action: Pick<Action, 'createdAt' | 'id'>): string {
  return encodeKeysetCursor(action.createdAt, action.id);
}

export class ActionCursorInvalid extends Error {}

export function parseActionCursor(cursor: string): { createdAt: number; id: string } {
  const decoded = decodeKeysetCursor(cursor);
  if (!decoded) throw new ActionCursorInvalid(INVALID_CURSOR_MESSAGE);
  return { createdAt: decoded.at, id: decoded.id };
}

export class ActionLockTaken extends Error {}

export function lostActionStart(
  error: unknown,
  state: ActionState,
  from: readonly ActionState[],
): boolean {
  if (error instanceof ActionLockTaken) return true;
  const code = (error as { code?: unknown } | null)?.code;
  return (
    state === 'running' &&
    !from.includes('running') &&
    typeof code === 'string' &&
    (code === '40P01' || code.startsWith('SQLITE_BUSY'))
  );
}

export function openActionTaken(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === '23505' || (typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT'));
}

export const ACTION_LOCK_PREFIX_PATTERN = `${ACTION_ID_PREFIX}%`;
