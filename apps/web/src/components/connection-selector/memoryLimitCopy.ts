export const MIB = 1024 * 1024;

export function memoryLimitText(bytes: number): string {
  const mib = bytes / MIB;
  return mib >= 1024 ? `${Number((mib / 1024).toFixed(2))} GiB` : `${Number(mib.toFixed(1))} MiB`;
}

/** Bytes for a limit typed in MiB, or null when it is not a number above 0. */
export function memoryLimitBytesOf(input: string): number | null {
  const mib = Number(input.trim());
  if (input.trim() === '' || !Number.isFinite(mib) || mib <= 0) return null;
  return Math.round(mib * MIB);
}
