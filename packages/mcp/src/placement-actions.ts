export interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  isError?: true;
}

export interface PlacementMove {
  targetShardId: string;
  ranges: Array<[number, number]>;
}

export type PlacementToolCall =
  | {
      tool: 'list_placement_actions';
      instanceId: string;
      state?: string[];
      from?: number;
      to?: number;
      cursor?: string;
      limit?: number;
    }
  | {
      tool: 'approve_placement_action';
      instanceId: string;
      actionId: string;
      moves: PlacementMove[];
    }
  | { tool: 'reject_placement_action'; instanceId: string; actionId: string }
  | { tool: 'cancel_placement_action'; instanceId: string; actionId: string }
  | { tool: 'rollback_placement_action'; instanceId: string; actionId: string };

export interface PlacementApi {
  request: (method: string, path: string, body?: unknown) => Promise<unknown>;
  unavailable: (instanceId: string) => Promise<ToolResult>;
}

interface LicenseError {
  __licenseError: true;
  requiredTier: string;
  currentTier: string;
  upgradeUrl: string;
}

interface HttpFailure {
  status: number;
  message: string;
  body?: unknown;
}

const text = (value: string, isError = false): ToolResult =>
  isError
    ? { content: [{ type: 'text', text: value }], isError: true }
    : { content: [{ type: 'text', text: value }] };

const isLicenseError = (data: unknown): data is LicenseError =>
  typeof data === 'object' && data !== null && (data as LicenseError).__licenseError === true;

const isHttpFailure = (err: unknown): err is HttpFailure =>
  err instanceof Error && typeof (err as Partial<HttpFailure>).status === 'number';

const field = (body: unknown, key: string): unknown =>
  typeof body === 'object' && body !== null ? (body as Record<string, unknown>)[key] : undefined;

function query(params: Record<string, string | number | undefined>): string {
  const parts = Object.entries(params)
    .filter((entry): entry is [string, string | number] => entry[1] !== undefined)
    .map(([key, value]) => `${key}=${encodeURIComponent(String(value))}`);
  return parts.length > 0 ? `?${parts.join('&')}` : '';
}

export function placementRequestOf(call: PlacementToolCall): {
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
} {
  const base = `/mcp/instance/${encodeURIComponent(call.instanceId)}/placement/actions`;
  switch (call.tool) {
    case 'list_placement_actions':
      return {
        method: 'GET',
        path: `${base}${query({
          state: call.state && call.state.length > 0 ? call.state.join(',') : undefined,
          from: call.from,
          to: call.to,
          cursor: call.cursor,
          limit: call.limit,
        })}`,
      };
    case 'approve_placement_action':
      return {
        method: 'POST',
        path: `${base}/${encodeURIComponent(call.actionId)}/approve`,
        body: { moves: call.moves },
      };
    case 'reject_placement_action':
      return { method: 'POST', path: `${base}/${encodeURIComponent(call.actionId)}/reject` };
    case 'cancel_placement_action':
      return { method: 'POST', path: `${base}/${encodeURIComponent(call.actionId)}/cancel` };
    case 'rollback_placement_action':
      return { method: 'POST', path: `${base}/${encodeURIComponent(call.actionId)}/rollback` };
  }
}

function blockersText(body: unknown): string {
  const blockers = field(body, 'blockers');
  if (!Array.isArray(blockers) || blockers.length === 0) return '';
  const lines = blockers.map((blocker) => {
    const kind = String(field(blocker, 'kind') ?? 'unknown');
    const detail = field(blocker, 'detail');
    return `- ${kind}${typeof detail === 'string' ? `: ${detail}` : ''}`;
  });
  return `\n${lines.join('\n')}`;
}

const ROLLBACK_REFUSED: Record<string, string> = {
  ranges_moved: 'some of its slots moved again since, so moving them back would undo later moves',
  too_old: 'it ended more than 24 hours ago',
  state:
    'only a move that succeeded, did not help, or whose rollback failed or was blocked, and that is not rolled back already, can be rolled back',
};

export function placementFailureText(call: PlacementToolCall, failure: HttpFailure): string {
  const { status, body } = failure;
  const reason = field(body, 'reason');
  const state = field(body, 'state');
  const message = field(body, 'message');
  if (status === 409 && reason === 'plan_changed') {
    return 'The plan changed since it was proposed, so nothing was moved. Read the action again with list_placement_actions and approve the moves it shows now.';
  }
  if (status === 409 && reason === 'not_proposed') {
    const ended = typeof message === 'string' ? ` ${message}` : '';
    return `Placement action ${(call as { actionId: string }).actionId} is ${String(state)}, not proposed, so it cannot be approved or rejected.${ended}`;
  }
  if (
    status === 409 &&
    call.tool === 'rollback_placement_action' &&
    typeof reason === 'string' &&
    reason in ROLLBACK_REFUSED
  ) {
    return `Placement action ${call.actionId} cannot be rolled back: ${ROLLBACK_REFUSED[reason]}. Nothing was moved.`;
  }
  if (status === 409 && reason === 'not_running') {
    return `Placement action ${(call as { actionId: string }).actionId} is not running, so there is nothing to cancel.`;
  }
  if (status === 409 && reason === 'foreign_job') {
    return `The running slot migration was not started by this action (${String(field(body, 'jobName'))}), so it was not cancelled.`;
  }
  if (status === 409 && typeof message === 'string') return message;
  if (status === 403) {
    const blockedBy = field(body, 'blockedBy');
    if (typeof blockedBy === 'string') {
      return `Blocked by ${blockedBy}: nothing was moved.${blockersText(body)}`;
    }
    return `Forbidden: ${failure.message}. Approving, rejecting, cancelling and rolling back need an admin when sign-in is on.`;
  }
  if (status === 502) {
    return `The server refused the slot migration: ${typeof message === 'string' ? message : failure.message}`;
  }
  return failure.message;
}

export async function runPlacementTool(
  api: PlacementApi,
  call: PlacementToolCall,
): Promise<ToolResult> {
  const { method, path, body } = placementRequestOf(call);
  let data: unknown;
  try {
    data = await api.request(method, path, body);
  } catch (err) {
    if (!isHttpFailure(err)) throw err;
    if (err.status === 404) {
      const missing = [err.message, field(err.body, 'message')].find(
        (message): message is string =>
          typeof message === 'string' && message.startsWith('No placement action'),
      );
      return missing ? text(missing, true) : api.unavailable(call.instanceId);
    }
    return text(placementFailureText(call, err), true);
  }
  if (isLicenseError(data)) {
    return text(
      `This feature requires a ${data.requiredTier} license (current tier: ${data.currentTier}). Upgrade at ${data.upgradeUrl}`,
    );
  }
  return text(JSON.stringify(data, null, 2));
}
