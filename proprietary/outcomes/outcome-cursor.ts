import type { OutcomeRecord } from '@betterdb/shared';

export interface OutcomeCursor {
  startedAt: number;
  id: string;
}

export class OutcomeParamsError extends Error {}

const CURSOR_PATTERN = /^[A-Za-z0-9_-]+$/;

export function encodeOutcomeCursor(record: Pick<OutcomeRecord, 'startedAt' | 'id'>): string {
  return Buffer.from(JSON.stringify([record.startedAt, record.id]), 'utf8').toString('base64url');
}

export function decodeOutcomeCursor(raw: string): OutcomeCursor {
  if (!CURSOR_PATTERN.test(raw)) throw new OutcomeParamsError('Invalid cursor');
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new OutcomeParamsError('Invalid cursor');
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 2 ||
    typeof parsed[0] !== 'number' ||
    !Number.isFinite(parsed[0]) ||
    typeof parsed[1] !== 'string' ||
    parsed[1] === ''
  ) {
    throw new OutcomeParamsError('Invalid cursor');
  }
  return { startedAt: parsed[0], id: parsed[1] };
}

export function compareOutcomes(
  a: Pick<OutcomeRecord, 'startedAt' | 'id'>,
  b: Pick<OutcomeRecord, 'startedAt' | 'id'>,
): number {
  if (a.startedAt !== b.startedAt) return b.startedAt - a.startedAt;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}
