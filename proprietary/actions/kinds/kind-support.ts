import type { ActionSupportIssue } from '@betterdb/shared';
import { isAclRefusal } from '../../placement/placement-support';

export const KIND_SUPPORT_CACHE_MS = 60_000;

export function isUnknownCommand(message: string): boolean {
  return /unknown (sub)?command/i.test(message);
}

export class RefusedCommands {
  private readonly refused = new Map<string, ActionSupportIssue>();

  note(connectionId: string, command: string, message: string): void {
    if (isAclRefusal(message)) {
      this.refused.set(connectionId, {
        reason: 'acl',
        detail: `The monitor's user was refused ${command} (NOPERM).`,
      });
    } else if (isUnknownCommand(message)) {
      this.refused.set(connectionId, {
        reason: 'command_unavailable',
        detail: `${command} is renamed or disabled on this server.`,
      });
    }
  }

  issueOf(connectionId: string): ActionSupportIssue | null {
    return this.refused.get(connectionId) ?? null;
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
