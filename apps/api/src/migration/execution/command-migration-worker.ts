import Valkey from 'iovalkey';
import type { DatabaseConnectionConfig } from '@betterdb/shared';
import type { ExecutionJob } from './execution-job';
import { migrateKey } from './type-handlers';
import { createHashFieldTtlContext } from './hash-field-ttl';
import { createClient, createTargetClient } from './client-factory';

const SCAN_COUNT = 500;
const TYPE_BATCH = 500;
const MIGRATE_BATCH = 50;

export interface CommandMigrationOptions {
  sourceConfig: DatabaseConnectionConfig;
  targetConfig: DatabaseConnectionConfig;
  sourceIsCluster: boolean;
  targetIsCluster: boolean;
  job: ExecutionJob;
  maxLogLines: number;
  /**
   * The run was forced past blocking issues. If the target then cannot store
   * hash field TTLs, hashes are copied without them instead of being skipped.
   */
  forced?: boolean;
}

/**
 * Run a command-based migration: SCAN source → TYPE → type-specific read/write → TTL.
 * Operates entirely in-process using iovalkey. No external binary needed.
 */
export async function runCommandMigration(opts: CommandMigrationOptions): Promise<void> {
  const { sourceConfig, targetConfig, sourceIsCluster, targetIsCluster, job, maxLogLines } = opts;
  const sourceClients: Valkey[] = [];
  const targetClient = createTargetClient(targetConfig, 'BetterDB-Migration-Target', targetIsCluster);
  const hashFieldTtl = createHashFieldTtlContext({ dropFieldTtls: opts.forced === true });

  try {
    await targetClient.connect();
    log(job, maxLogLines, `Connected to target${targetIsCluster ? ' (cluster mode)' : ''}`);

    // Build source clients (one per cluster master, or single standalone)
    if (sourceIsCluster) {
      const discoveryClient = createClient(sourceConfig, 'BetterDB-Migration-Discovery');
      await discoveryClient.connect();
      try {
        const nodesRaw = await discoveryClient.call('CLUSTER', 'NODES') as string;
        const masters = parseClusterMasters(nodesRaw);
        log(job, maxLogLines, `Cluster mode: ${masters.length} master(s) detected`);
        for (const { host, port } of masters) {
          const client = new Valkey({
            host,
            port,
            username: sourceConfig.username || undefined,
            password: sourceConfig.password || undefined,
            tls: sourceConfig.tls ? {} : undefined,
            lazyConnect: true,
            connectionName: 'BetterDB-Migration-Source',
          });
          await client.connect();
          sourceClients.push(client);
        }
      } finally {
        await discoveryClient.quit();
      }
    } else {
      const client = createClient(sourceConfig, 'BetterDB-Migration-Source');
      await client.connect();
      sourceClients.push(client);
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

    job.progress = 100;
    if (hashFieldTtl.fieldsWithTtl > 0) {
      log(job, maxLogLines, `Hash field TTLs preserved on ${hashFieldTtl.fieldsWithTtl.toLocaleString()} field(s)`);
    }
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
    log(job, maxLogLines,
      `Migration complete: ${job.keysTransferred.toLocaleString()} transferred, ${keysSkipped} skipped out of ${totalKeys.toLocaleString()} total`);

  } finally {
    await Promise.allSettled([...sourceClients, targetClient].map(c => c.quit()));
  }
}

// ── Helpers ──

function parseClusterMasters(nodesRaw: string): Array<{ host: string; port: number }> {
  const results: Array<{ host: string; port: number }> = [];
  for (const line of nodesRaw.split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split(' ');
    const flags = parts[2] ?? '';
    if (!flags.includes('master')) continue;
    if (flags.includes('fail') || flags.includes('noaddr')) continue;
    // address format: host:port@clusterport (host may be IPv6, e.g. [::1]:6379@16379)
    const addrPart = (parts[1] ?? '').split('@')[0];
    const lastColon = addrPart.lastIndexOf(':');
    let host = lastColon > 0 ? addrPart.substring(0, lastColon) : '';
    const port = lastColon > 0 ? parseInt(addrPart.substring(lastColon + 1), 10) : NaN;
    // Strip IPv6 brackets — iovalkey expects bare addresses
    if (host.startsWith('[') && host.endsWith(']')) {
      host = host.slice(1, -1);
    }
    if (host && !isNaN(port)) {
      results.push({ host, port });
    }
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
  return (job.status as string) === 'cancelled';
}

function log(job: ExecutionJob, maxLines: number, message: string): void {
  const timestamp = new Date().toISOString().replace('T', ' ').replace('Z', '');
  const line = `[${timestamp}] ${message}`;
  job.logs.push(line);
  if (job.logs.length > maxLines) {
    job.logs.shift();
  }
}
