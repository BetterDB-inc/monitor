import { createHash } from 'crypto';
import type { ActionSupportIssue } from '@betterdb/shared';
import { isAclRefusal } from '../../placement/placement-support';

export const KIND_SUPPORT_CACHE_MS = 60_000;

export function isUnknownCommand(message: string): boolean {
  return /unknown (sub)?command/i.test(message);
}

export const REFUSAL_REMEMBERED_MS = 10 * 60_000;

export class RefusedCommands {
  private readonly refused = new Map<string, { issue: ActionSupportIssue; at: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  note(connectionId: string, command: string, message: string): void {
    if (isAclRefusal(message)) {
      this.refused.set(connectionId, {
        issue: {
          reason: 'acl',
          detail: `The monitor's user was refused ${command} (NOPERM). BetterDB checks again 10 minutes after the refusal.`,
        },
        at: this.now(),
      });
    } else if (isUnknownCommand(message)) {
      this.refused.set(connectionId, {
        issue: {
          reason: 'command_unavailable',
          detail: `${command} is renamed or disabled on this server. BetterDB checks again 10 minutes after the refusal.`,
        },
        at: this.now(),
      });
    }
  }

  issueOf(connectionId: string): ActionSupportIssue | null {
    const refused = this.refused.get(connectionId);
    if (!refused) return null;
    if (this.now() - refused.at >= REFUSAL_REMEMBERED_MS) {
      this.refused.delete(connectionId);
      return null;
    }
    return refused.issue;
  }

  forget(connectionId: string): void {
    this.refused.delete(connectionId);
  }
}

export class SupportCache<T> {
  private readonly entries = new Map<string, { at: number; value: T }>();

  constructor(private readonly ttlMs: number = KIND_SUPPORT_CACHE_MS) {}

  async read(key: string, now: number, compute: () => Promise<T>): Promise<T> {
    const cached = this.entries.get(key);
    if (cached && now - cached.at < this.ttlMs) return cached.value;
    const value = await compute();
    this.entries.set(key, { at: now, value });
    return value;
  }

  clear(key: string): void {
    this.entries.delete(key);
  }
}

// A short, order-free key for a set of ids, for proposal keys that change with the set.
export function idsKey(ids: readonly string[]): string {
  return createHash('sha1')
    .update([...ids].sort().join(','))
    .digest('hex')
    .slice(0, 12);
}

export function parseSlotRanges(slots: string): [number, number][] {
  return slots
    .split(/\s+/)
    .filter(Boolean)
    .flatMap((part): [number, number][] => {
      const [start, end] = part.split('-').map(Number);
      if (!Number.isInteger(start)) return [];
      return [[start, Number.isInteger(end) ? end : start]];
    });
}
