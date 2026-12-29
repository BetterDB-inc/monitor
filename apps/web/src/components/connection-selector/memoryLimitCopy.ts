import type { InheritedMemoryLimit } from '@betterdb/shared';

export const MIB = 1024 * 1024;

// What the API takes: MEMORY_LIMIT_MIN_BYTES and MEMORY_LIMIT_MAX_BYTES there.
const MIN_BYTES = MIB;
const MAX_BYTES = 64 * 1024 ** 4;

export function memoryLimitText(bytes: number): string {
  const mib = bytes / MIB;
  return mib >= 1024 ? `${Number((mib / 1024).toFixed(2))} GiB` : `${Number(mib.toFixed(1))} MiB`;
}

/** A limit that is not set on the connection itself, with where it is set. */
export function inheritedLimitText({ bytes, source }: InheritedMemoryLimit): string {
  if (source === 'environment') return `${memoryLimitText(bytes)}, from DB_MEMORY_LIMIT_BYTES`;
  if (source === 'seed') return `${memoryLimitText(bytes)}, from the seed connection`;
  return `${memoryLimitText(bytes)}, reported by the platform`;
}

/** The limit as the field in MiB shows it, to one decimal. */
export function memoryLimitInput(bytes: number): string {
  return String(Number((bytes / MIB).toFixed(1)));
}

/** Bytes for a limit typed in MiB, or null when the API would not take it. */
export function memoryLimitBytesOf(input: string): number | null {
  if (input.trim() === '') return null;
  const bytes = Math.round(Number(input) * MIB);
  return Number.isSafeInteger(bytes) && bytes >= MIN_BYTES && bytes <= MAX_BYTES ? bytes : null;
}
