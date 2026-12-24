/**
 * Test helper: gives a mock client a `pipeline()` / `multi()` that records the
 * queued commands and, on exec, runs each one through the client's own mocks
 * (`call(...)` for `.call`, `client[name](...)` for named commands). That keeps
 * assertions on `client.call` working while the code under test batches HFE
 * commands behind a routed command (HLEN / HSET).
 *
 * With `transaction: true`, an unknown-command or NOPERM reply aborts the whole
 * batch with EXECABORT, as a server does for queue-time errors inside MULTI.
 */
type Queued = { name: string; args: unknown[] };

export interface RecordedBatch {
  queue: Queued[];
  exec: jest.Mock;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function attachRecordingBatch(client: any, method: 'pipeline' | 'multi', opts: { transaction?: boolean } = {}): RecordedBatch[] {
  const batches: RecordedBatch[] = [];
  client[method] = jest.fn(() => {
    const queue: Queued[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const batch: any = { queue };
    for (const name of ['hlen', 'hset', 'hdel', 'type', 'zadd', 'call']) {
      batch[name] = jest.fn((...args: unknown[]) => {
        queue.push({ name, args });
        return batch;
      });
    }
    batch.exec = jest.fn(async () => {
      const results: [Error | null, unknown][] = [];
      for (const q of queue) {
        try {
          // Named commands without their own mock run through client.call('NAME', …),
          // so assertions on client.call see every command the batch sent.
          const fn =
            q.name === 'call'
              ? client.call
              : client[q.name] ?? (client.call && ((...a: unknown[]) => client.call(q.name.toUpperCase(), ...a)));
          results.push([null, fn ? await fn(...q.args) : null]);
        } catch (err) {
          results.push([err as Error, null]);
        }
      }
      if (opts.transaction) {
        const queueErrors = results
          .map(([err]) => err)
          .filter((err): err is Error => !!err && /unknown command|NOPERM/i.test(err.message));
        if (queueErrors.length > 0) {
          const abort = new Error('EXECABORT Transaction discarded because of previous errors.') as Error & {
            previousErrors?: Error[];
          };
          abort.previousErrors = queueErrors;
          throw abort;
        }
      }
      return results;
    });
    batches.push(batch);
    return batch;
  });
  return batches;
}
