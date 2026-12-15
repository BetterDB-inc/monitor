const BYTE_UNITS = ['K', 'M', 'G', 'T', 'P'];

/** Valkey's own `*_human` format: 1000B, 30.00K, 23.07M. Null for a value that isn't a byte count. */
export function bytesToHuman(raw: string | number): string | null {
  const bytes = Number(raw);
  if (!Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${Math.floor(bytes)}B`;
  let scaled = bytes;
  for (const unit of BYTE_UNITS) {
    scaled /= 1024;
    if (scaled < 1024) return `${scaled.toFixed(2)}${unit}`;
  }
  return `${Math.floor(bytes)}B`;
}
