import type { Action, ActionBlocker, ActionKindSupport, ActionResult } from '@betterdb/shared';
import { ApiError } from '../../../api/client';

const STATE_LABELS: Record<string, string> = {
  proposed: 'Proposed',
  approved: 'Waiting to run',
  running: 'Running',
  succeeded: 'Done',
  failed: 'Failed',
  rejected: 'Rejected',
  expired: 'Expired',
  blocked: 'Blocked',
};

export type Variant = 'default' | 'secondary' | 'destructive' | 'outline' | 'success' | 'warning';

export const STATE_VARIANTS: Record<string, Variant> = {
  proposed: 'secondary',
  approved: 'warning',
  running: 'warning',
  succeeded: 'success',
  failed: 'destructive',
  blocked: 'destructive',
};

export function stateLabel(state: string): string {
  return STATE_LABELS[state] ?? state.replace(/_/g, ' ');
}

export function nodeCounts(result: ActionResult | null): string | null {
  if (!result || result.nodes.length === 0) return null;
  const count = (statuses: string[]) =>
    result.nodes.filter((node) => statuses.includes(node.status)).length;
  return `${count(['done'])} done · ${count(['skipped'])} skipped · ${count([
    'failed',
    'maybe_sent',
    'not_sent',
  ])} failed`;
}

export function nodeCountOf(action: Pick<Action, 'commands'>): number {
  return new Set(action.commands.map((command) => command.nodeId)).size;
}

export function refusalBlockers(error: unknown): ActionBlocker[] | null {
  if (!(error instanceof ApiError)) return null;
  const payload = error.payload as { blockers?: unknown; message?: unknown } | null;
  if (payload && Array.isArray(payload.blockers)) return payload.blockers as ActionBlocker[];
  return null;
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const payload = error.payload as { message?: unknown; why?: unknown; detail?: unknown } | null;
    for (const value of [payload?.why, payload?.detail, payload?.message]) {
      if (typeof value === 'string' && value) return value;
    }
  }
  return error instanceof Error ? error.message : 'Something went wrong';
}

export function supportSentences(support: ActionKindSupport): string[] {
  return support.issues.map((issue) => issue.detail);
}
