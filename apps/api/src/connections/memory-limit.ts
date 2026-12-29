/**
 * The memory a monitored node may use before the kernel kills it. In a
 * container that is the cgroup limit, which the server does not report: INFO's
 * total_system_memory is the host's RAM. The limit is taken, in this order,
 * from the connection's own setting, from the platform that runs the node, and
 * otherwise from the host's RAM.
 */

/** Where the limit came from: the connection's setting, the platform, or the host's RAM. */
export type MemoryLimitBasis = 'explicit' | 'platform' | 'host';

export interface MemoryLimit {
  bytes: number;
  basis: MemoryLimitBasis;
}

/** A limit known ahead of INFO: the connection's setting or the platform's. */
export type KnownMemoryLimit = MemoryLimit & { basis: 'explicit' | 'platform' };

/**
 * A platform that knows the memory limit of the nodes it runs (BetterDB cloud's
 * provisioning; a Kubernetes pod lookup). Synchronous, as it is asked on every
 * poll: a source that has to fetch keeps its own cache and answers null until
 * it has read.
 */
export interface MemoryLimitSource {
  limitBytes(connectionId: string, nodeAddr: string): number | null;
}

/**
 * The smallest limit taken: 1 MiB, below any server. The API takes bytes and
 * the UI MiB, so a smaller figure is MiB sent as bytes.
 */
export const MEMORY_LIMIT_MIN_BYTES = 1024 ** 2;

/** The largest limit a connection may be given: 64 TiB, far above any node. */
export const MEMORY_LIMIT_MAX_BYTES = 64 * 1024 ** 4;

/**
 * A stored, requested or reported limit as whole bytes, or null when it is not
 * a usable one: not whole, under MEMORY_LIMIT_MIN_BYTES or over
 * MEMORY_LIMIT_MAX_BYTES.
 */
export function normalizeMemoryLimitBytes(value: unknown): number | null {
  const bytes = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes)) return null;
  return bytes >= MEMORY_LIMIT_MIN_BYTES && bytes <= MEMORY_LIMIT_MAX_BYTES ? bytes : null;
}

/** The Valkey instance BetterDB Cloud provisioned for the workspace, as the app's env names it. */
export const cloudValkeyLimitSource: MemoryLimitSource = {
  limitBytes(_connectionId, nodeAddr) {
    const host = process.env.CLOUD_VALKEY_HOST?.toLowerCase();
    if (!host || nodeAddr.toLowerCase() !== `${host}:6379`) return null;
    return normalizeMemoryLimitBytes(process.env.CLOUD_VALKEY_MEMORY_LIMIT_BYTES);
  },
};

/**
 * The limit a memory check divides by. A known limit at or above the host's
 * RAM says the node has the whole host: the RAM runs out first, so the host's
 * RAM stands then, with its wording and advice. Null when neither is known.
 */
export function effectiveMemoryLimit(
  known: KnownMemoryLimit | null,
  totalSystemMemory: number | null,
): MemoryLimit | null {
  const host = totalSystemMemory !== null && totalSystemMemory > 0 ? totalSystemMemory : null;
  if (known && known.bytes > 0 && (host === null || known.bytes < host)) return known;
  return host === null ? null : { bytes: host, basis: 'host' };
}

/**
 * How many times maxmemory the host's RAM is before the node is taken to run
 * in a container. A dedicated host is sized near twice maxmemory, the room a
 * fork needs, so one with four times as much is rare; a container sits on a
 * node shared with others, whose RAM is many times its own share.
 */
export const HOST_MEMORY_CONTAINER_RATIO = 4;

/**
 * Whether a node judged against the host's RAM looks like it runs under a lower
 * limit: maxmemory is set and the host has at least HOST_MEMORY_CONTAINER_RATIO
 * times as much. A guess: a small cache on a large host reads the same, and a
 * container with no maxmemory is not seen.
 */
export function hostMemoryLooksShared(
  maxmemory: number | null,
  totalSystemMemory: number | null,
): boolean {
  if (maxmemory === null || maxmemory <= 0) return false;
  if (totalSystemMemory === null || totalSystemMemory <= 0) return false;
  return totalSystemMemory >= HOST_MEMORY_CONTAINER_RATIO * maxmemory;
}

/**
 * Whether a node's fork memory check may read lower than it is: no limit is
 * known for it, from the connection or the platform, and its host's RAM looks
 * shared. The one test behind the dashboard advisory and the note on a snapshot
 * retry, so setting any limit, also one at or above the host's RAM, ends both.
 */
export function memoryLimitLooksMissing(
  limitKnown: boolean,
  maxmemory: number | null,
  totalSystemMemory: number | null,
): boolean {
  return !limitKnown && hostMemoryLooksShared(maxmemory, totalSystemMemory);
}

export function memoryLimitBasisText(basis: MemoryLimitBasis): string {
  if (basis === 'explicit') return "the connection's memory limit";
  if (basis === 'platform') return "the platform's memory limit";
  return 'total system memory';
}
