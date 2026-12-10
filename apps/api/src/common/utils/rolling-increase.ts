interface Reading {
  at: number;
  total: number;
}

/**
 * How much a cumulative counter went up over the last `windowMs`, per key.
 *
 * The first reading of a key is its starting point and counts as no increase.
 * A total lower than the one before means the counter restarted, so the key
 * starts over. Only readings that change the total are kept, so a counter that
 * moves every 30 seconds holds about ten readings for a five minute window,
 * however often it is read.
 */
export class RollingIncrease {
  private readonly readings = new Map<string, Reading[]>();

  constructor(private readonly windowMs: number) {}

  record(key: string, total: number, now: number): number {
    let held = this.readings.get(key) ?? [];
    if (held.length > 0 && total < held[held.length - 1].total) held = [];
    if (held.length === 0 || held[held.length - 1].total !== total) held.push({ at: now, total });
    // held[0] is the total as the window opened: drop it once the next reading
    // is that old too.
    while (held.length > 1 && held[1].at <= now - this.windowMs) held.shift();
    this.readings.set(key, held);
    return total - held[0].total;
  }

  forget(key: string): void {
    this.readings.delete(key);
  }
}
