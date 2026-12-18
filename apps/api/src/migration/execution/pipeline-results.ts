import type Valkey from 'iovalkey';
import type { ChainableCommander } from 'iovalkey';

/**
 * Run a pipeline and return its replies, throwing the first per-command error.
 *
 * `pipeline.exec()` resolves even when individual commands fail (OOM on the
 * target, a wrong type, an ACL denial); each result is an `[error, reply]`
 * pair. Callers that ignore those pairs report partially written keys as
 * transferred.
 */
export async function execPipeline(pipeline: ChainableCommander): Promise<unknown[]> {
  const results = await pipeline.exec();
  if (!results) throw new Error('pipeline returned no results');
  return results.map(([err, reply]) => {
    if (err) throw err;
    return reply;
  });
}

/**
 * Cluster routing note: iovalkey finds a command's key by looking its name up in
 * a lowercase command table, without lowercasing it. `call('RPUSH', key, …)`
 * therefore names no key, and a cluster client sends it to a random master,
 * where it only lands after a MOVED redirect and a slot-cache refresh. Target
 * writes use lowercase names (`call('rpush', …)`) or the named methods.
 *
 * Some commands name no key even in lowercase (XGROUP and other container
 * commands). Run those through `callRoutedByKey`.
 */

/**
 * Run `command` with a cluster client routed to `key`'s slot: it is pipelined
 * behind EXISTS on the same key, which iovalkey can route. Same round trip as a
 * plain call. Throws `command`'s own error unchanged.
 */
export async function callRoutedByKey(
  client: Valkey,
  key: string | Buffer,
  command: string,
  ...args: (string | Buffer | number)[]
): Promise<unknown> {
  const results = await client.pipeline().exists(key).call(command, ...args).exec();
  if (!results || results.length < 2) throw new Error(`${command} returned no result`);
  const [err, reply] = results[1];
  if (err) throw err;
  return reply;
}
