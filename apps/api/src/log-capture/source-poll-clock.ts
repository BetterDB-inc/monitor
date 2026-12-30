/**
 * End of the last completed poll per connection, log source and log.
 *
 * Log ids belong to one server process, so the time since the previous poll
 * only explains a hole in that process's ids. Keying by the log source (the
 * run id key from LogSourceTracker) means a connection that moves to another
 * node, or back, is compared with its last poll of that same node rather
 * than with whichever node it read last.
 */
export class SourcePollClock {
  private readonly times = new Map<string, Map<string, number>>();

  get(connectionId: string, sourceKey: string, log: string): number | null {
    return this.times.get(connectionId)?.get(`${sourceKey}\u0000${log}`) ?? null;
  }

  set(connectionId: string, sourceKey: string, log: string, at: number): void {
    let logs = this.times.get(connectionId);
    if (logs === undefined) {
      logs = new Map();
      this.times.set(connectionId, logs);
    }
    logs.set(`${sourceKey}\u0000${log}`, at);
  }

  forget(connectionId: string): void {
    this.times.delete(connectionId);
  }
}
