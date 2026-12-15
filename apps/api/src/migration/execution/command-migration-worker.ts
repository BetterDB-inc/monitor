import Valkey from 'iovalkey';
import type { MigrationConnectionConfig } from '../migration-endpoints';
import type { ExecutionJob } from './execution-job';
import { migrateKey } from './type-handlers';
import { createHashFieldTtlContext, type HashFieldTtlContext } from './hash-field-ttl';
import { attachTlsRefresh, createClient, createTargetClient, nodeClientAuthOptions } from './client-factory';
import { MetricsParser } from '../../database/parsers/metrics.parser';
import { parseNodeAddress } from '../function-presence';

const SCAN_COUNT = 500;
const TYPE_BATCH = 500;
const MIGRATE_BATCH = 50;

export interface CommandMigrationOptions {
  sourceConfig: MigrationConnectionConfig;
  targetConfig: MigrationConnectionConfig;
  sourceIsCluster: boolean;
  targetIsCluster: boolean;
  job: ExecutionJob;
  maxLogLines: number;
  /**
   * The run was forced past the `hfe` blocker. If the target then cannot store
   * hash field TTLs, hashes are copied without them instead of being skipped.
   * Forcing past any other blocker leaves this false.
   */
  dropFieldTtls?: boolean;
}

/**
 * Run a command-based migration: SCAN source → TYPE → type-specific read/write → TTL.
 * Operates entirely in-process using iovalkey. No external binary needed.
 */
export async function runCommandMigration(opts: CommandMigrationOptions): Promise<void> {
  const { sourceConfig, targetConfig, sourceIsCluster, targetIsCluster, job, maxLogLines } = opts;
  const sourceClients: Valkey[] = [];
  const onTlsRefreshError = (message: string) => log(job, maxLogLines, message);
  const targetClient = createTargetClient(targetConfig, 'BetterDB-Migration-Target', targetIsCluster, onTlsRefreshError);
  const hashFieldTtl = createHashFieldTtlContext({ dropFieldTtls: opts.dropFieldTtls === true });
  const dropConnections = () => {
    for (const client of [...sourceClients, targetClient]) client.disconnect();
  };
  job.dropConnections = dropConnections;

  try {
    if (job.tunnelError !== undefined) return;
    await targetClient.connect();
    log(job, maxLogLines, `Connected to target${targetIsCluster ? ' (cluster mode)' : ''}`);

    // Build source clients (one per cluster master, or single standalone)
    if (sourceIsCluster) {
      const discoveryClient = createClient(sourceConfig, 'BetterDB-Migration-Discovery', onTlsRefreshError);
      try {
        // Inside the try so a failed first dial still reaches the cleanup below
        // and stops iovalkey's reconnect loop.
        await discoveryClient.connect();
        const nodesRaw = await discoveryClient.call('CLUSTER', 'NODES') as string;
        const masters = parseClusterMasters(nodesRaw);
        log(job, maxLogLines, `Cluster mode: ${masters.length} master(s) detected`);
        for (const { host, port, hostname } of masters) {
          const client = new Valkey({
            host,
            port,
            ...nodeClientAuthOptions(sourceConfig, host, hostname),
            lazyConnect: true,
            connectTimeout: 10_000,
            commandTimeout: 15_000,
            connectionName: 'BetterDB-Migration-Source',
          });
          attachTlsRefresh(client, sourceConfig, host, hostname, onTlsRefreshError);
          // Register before connecting: a client whose first dial fails keeps
          // reconnecting in the background unless the outer cleanup quits it.
          sourceClients.push(client);
          try {
            await client.connect();
          } catch (err) {
            client.disconnect();
            throw err;
          }
        }
      } finally {
        if (discoveryClient.status === 'ready') {
          await discoveryClient.quit().catch(() => discoveryClient.disconnect());
        } else {
          discoveryClient.disconnect();
        }
      }
    } else {
      const client = createClient(sourceConfig, 'BetterDB-Migration-Source', onTlsRefreshError);
      // Register before connecting so the outer cleanup quits it, and stop the
      // reconnect loop iovalkey starts when the first dial fails.
      sourceClients.push(client);
      if (job.tunnelError !== undefined) return;
      try {
        await client.connect();
      } catch (err) {
        client.disconnect();
        throw err;
      }
    }

    log(job, maxLogLines, `Connected to source (${sourceClients.length} node(s))`);

    // Count total keys across all source nodes for progress tracking
    let totalKeys = 0;
    for (const client of sourceClients) {
      const dbsize = await client.dbsize();
      totalKeys += dbsize;
    }
    job.totalKeys = totalKeys;
    log(job, maxLogLines, `Total keys to migrate: ${totalKeys.toLocaleString()}`);

    if (isCancelled(job)) return;

    if (totalKeys === 0) {
      log(job, maxLogLines, 'No keys to migrate');
      job.progress = 100;
      return;
    }

    // Scan and migrate each source node
    let keysProcessed = 0;
    let keysSkipped = 0;

    for (let nodeIdx = 0; nodeIdx < sourceClients.length; nodeIdx++) {
      const sourceClient = sourceClients[nodeIdx];
      if (isCancelled(job)) return;

      if (sourceClients.length > 1) {
        log(job, maxLogLines, `Scanning node ${nodeIdx + 1}/${sourceClients.length}...`);
      }

      let cursor = '0';
      do {
        if (isCancelled(job)) return;

        const [nextCursor, keys] = await sourceClient.scan(cursor, 'COUNT', SCAN_COUNT);
        cursor = nextCursor;

        if (keys.length === 0) continue;

        // Batch TYPE lookup
        const types = await batchType(sourceClient, keys);

        // Migrate keys in parallel batches for throughput
        for (let batchStart = 0; batchStart < keys.length; batchStart += MIGRATE_BATCH) {
          if (isCancelled(job)) return;

          const batchEnd = Math.min(batchStart + MIGRATE_BATCH, keys.length);
          const batchPromises: Promise<void>[] = [];

          for (let i = batchStart; i < batchEnd; i++) {
            const key = keys[i];
            const type = types[i];

            if (type === 'none') {
              // Key expired between SCAN and TYPE
              keysProcessed++;
              continue;
            }

            batchPromises.push(
              migrateKey(sourceClient, targetClient, key, type, { hashFieldTtl }).then(result => {
                if (result.ok) {
                  job.keysTransferred++;
                  if (result.warning) {
                    log(job, maxLogLines, `WARN ${key} (${type}): ${result.warning}`);
                  }
                } else {
                  keysSkipped++;
                  job.keysSkipped = keysSkipped;
                  log(job, maxLogLines, `SKIP ${key} (${type}): ${result.error}`);
                }
                keysProcessed++;
              }),
            );
          }

          await Promise.all(batchPromises);
          job.progress = Math.min(99, Math.round((keysProcessed / totalKeys) * 100));
        }

        // Periodic progress log
        if (keysProcessed % 5000 < keys.length) {
          log(job, maxLogLines,
            `Progress: ${keysProcessed.toLocaleString()}/${totalKeys.toLocaleString()} keys ` +
            `(${job.keysTransferred.toLocaleString()} transferred, ${keysSkipped} skipped)`);
        }
      } while (cursor !== '0');
    }

    if (isCancelled(job)) return;

    job.progress = 100;
    if (hashFieldTtl.fieldsWithTtl > 0) {
      log(job, maxLogLines, `Hash field TTLs preserved on ${hashFieldTtl.fieldsWithTtl.toLocaleString()} field(s)`);
    }
    log(job, maxLogLines,
      `Migration complete: ${job.keysTransferred.toLocaleString()} transferred, ${keysSkipped} skipped out of ${totalKeys.toLocaleString()} total`);

  } finally {
    // In the finally so a cancelled or failed run still explains the field TTLs it lost.
    pushHashFieldTtlNotices(job, hashFieldTtl);
    try {
      if (job.tunnelError !== undefined) {
        dropConnections();
      } else {
        await Promise.allSettled([...sourceClients, targetClient].map(c => c.quit()));
      }
    } finally {
      job.dropConnections = undefined;
    }
  }
}

// ── Helpers ──

/** Job notices for hash field TTLs that were not copied. Runs on every exit of a run. */
export function pushHashFieldTtlNotices(job: ExecutionJob, hashFieldTtl: HashFieldTtlContext): void {
  if (hashFieldTtl.source === 'denied') {
    job.notices.push(
      'Hash field TTLs were not copied: the source user may not run HPTTL (NOPERM). Allow +hpttl to preserve per-field expiry.',
    );
  }
  if (hashFieldTtl.fieldTtlsDropped > 0) {
    job.notices.push(
      `Hash field TTLs were dropped on ${hashFieldTtl.fieldTtlsDropped.toLocaleString()} field(s): the target does not support ` +
        'hash field expiry (needs Valkey 9.0+ or Redis 7.4+). The migration was forced, so those fields were copied without their TTLs and will not expire.',
    );
  }
  if (hashFieldTtl.keysNotCopiedCount > 0) {
    const more = hashFieldTtl.keysNotCopiedCount - hashFieldTtl.keysNotCopied.length;
    job.notices.push(
      `${hashFieldTtl.keysNotCopiedCount.toLocaleString()} hash(es) with field TTLs were not copied: the target does not support ` +
        `hash field expiry (needs Valkey 9.0+ or Redis 7.4+). Keys: ${hashFieldTtl.keysNotCopied.join(', ')}` +
        (more > 0 ? ` and ${more.toLocaleString()} more` : ''),
    );
  }
}

export function parseClusterMasters(nodesRaw: string): Array<{ host: string; port: number; hostname?: string }> {
  const results: Array<{ host: string; port: number; hostname?: string }> = [];
  for (const node of MetricsParser.parseClusterNodes(nodesRaw)) {
    // Exact flag match: a `fail?` (pfail) master is only suspected down and still serves.
    if (!node.flags.includes('master') || node.flags.includes('fail') || node.flags.includes('noaddr')) continue;
    const { host, port } = parseNodeAddress(node.address);
    // The announced hostname (cluster-announce-hostname) is what the node's certificate names.
    if (host && !isNaN(port)) results.push(node.hostname ? { host, port, hostname: node.hostname } : { host, port });
  }
  return results;
}

async function batchType(client: Valkey, keys: string[]): Promise<string[]> {
  const pipeline = client.pipeline();
  for (const key of keys) {
    pipeline.type(key);
  }
  const results = await pipeline.exec();
  return (results ?? []).map(([err, val]) => {
    if (err) return 'none';
    return String(val);
  });
}

function isCancelled(job: ExecutionJob): boolean {
  return (job.status as string) === 'cancelled' || job.tunnelError !== undefined;
}

function log(job: ExecutionJob, maxLines: number, message: string): void {
  const timestamp = new Date().toISOString().replace('T', ' ').replace('Z', '');
  const line = `[${timestamp}] ${message}`;
  job.logs.push(line);
  if (job.logs.length > maxLines) {
    job.logs.shift();
  }
}
