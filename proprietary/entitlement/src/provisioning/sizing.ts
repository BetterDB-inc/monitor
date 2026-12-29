export interface ValkeySizing {
  /** Container memory limit, e.g. "1Gi" / "1536Mi". */
  memoryLimit: string;
  /** PersistentVolumeClaim size, e.g. "2Gi". */
  persistenceSize: string;
}

const UNIT_TO_MI: Record<string, number> = {
  kb: 1 / 1024,
  mb: 1,
  gb: 1024,
};

/**
 * Hard ceiling on the requested maxmemory (2gb — the largest size offered in
 * the UI). Enforced at the API boundary (CreateValkeyInstanceDto) and again in
 * ValkeyInstanceService so a hand-crafted API call can't provision an
 * arbitrarily large pod and volume.
 */
export const MAX_VALKEY_MAXMEMORY_MI = 2048;

/**
 * Parses a maxmemory string ("768mb", "1gb", ...) into MiB. Returns null for
 * missing, unparseable, or non-positive values.
 */
export function parseMaxmemoryMi(maxmemory: string): number | null {
  const match = maxmemory.trim().match(/^(\d+)(kb|mb|gb)$/i);
  if (!match) return null;
  const mi = Math.ceil(Number(match[1]) * UNIT_TO_MI[match[2].toLowerCase()]);
  return Number.isFinite(mi) && mi > 0 ? mi : null;
}

export function formatMi(mi: number): string {
  return mi % 1024 === 0 ? `${mi / 1024}Gi` : `${mi}Mi`;
}

export interface AppPodBudget {
  requestCpuM: number;
  requestMemMi: number;
  limitCpuM: number;
  limitMemMi: number;
}

/**
 * The Monitor app pod's resource budget. Single source for both the
 * Deployment's resources and the namespace ResourceQuota, which must agree or
 * quota admission rejects the pod. The demo tenant gets double the standard
 * budget: it serves public scrapers and the OTLP metrics mirror on top of
 * normal UI traffic.
 */
export function appPodBudget(isDemo: boolean): AppPodBudget {
  return isDemo
    ? { requestCpuM: 500, requestMemMi: 512, limitCpuM: 1000, limitMemMi: 1024 }
    : { requestCpuM: 250, requestMemMi: 256, limitCpuM: 500, limitMemMi: 512 };
}

/**
 * The chart's default container memory limit in MiB (values.yaml
 * resources.limits.memory: 512Mi). Applied when no maxmemory override is set,
 * and used as the floor for the sized case.
 */
export const VALKEY_DEFAULT_LIMIT_MI = 512;

/**
 * The container memory limit in MiB the chart will be rendered with for a given
 * maxmemory: 2x maxmemory (see computeValkeySizing), floored at the chart
 * default and capped at the 2gb tier. Returns the chart default for a missing
 * or unparseable maxmemory. Callers (e.g. the namespace ResourceQuota) use this
 * to reserve exactly the headroom the Valkey pod will request.
 */
export function valkeyMemoryLimitMi(maxmemory: string | null): number {
  const mi = maxmemory ? parseMaxmemoryMi(maxmemory) : null;
  if (mi === null) return VALKEY_DEFAULT_LIMIT_MI;
  const cappedMi = Math.min(mi, MAX_VALKEY_MAXMEMORY_MI);
  return Math.max(VALKEY_DEFAULT_LIMIT_MI, cappedMi * 2);
}

/**
 * The env that tells the tenant's Monitor app the memory limit of the Valkey
 * instance provisioned for it. Valkey reports the RAM of its host, so the app
 * cannot read the limit itself. Plain values: they are the ones the chart is
 * rendered with, and change only with a new instance.
 */
export function cloudValkeyEnv(
  host: string,
  maxmemory: string | null,
): { name: string; value: string }[] {
  return [
    { name: 'CLOUD_VALKEY_HOST', value: host },
    {
      name: 'CLOUD_VALKEY_MEMORY_LIMIT_BYTES',
      value: String(valkeyMemoryLimitMi(maxmemory) * 1024 * 1024),
    },
  ];
}

/**
 * Derives pod and volume sizing from the requested Valkey maxmemory so the
 * container limit scales with the instance size instead of staying at the
 * chart default (512Mi).
 *
 * Ratios follow the chart's documented tenant profile
 * (values-cloud-tenant.yaml: maxmemory 512mb ↔ 1Gi limit, 2Gi volume):
 * - limit = 2x maxmemory: a BGREWRITEAOF/RDB-save fork's copy-on-write pages
 *   plus rewrite buffers can spike RSS well above maxmemory under write load;
 *   keeping maxmemory near half the limit avoids OOMKills mid-rewrite.
 * - volume = 4x maxmemory: holds RDB + AOF + rewrite headroom.
 *
 * Never sizes below the chart defaults (512Mi limit, 1Gi volume). Memory
 * requests are left at the chart default on purpose, matching the tenant
 * profile. Returns null for a missing or unparseable maxmemory so the chart
 * defaults apply.
 */
export function computeValkeySizing(maxmemory: string | null): ValkeySizing | null {
  if (!maxmemory) return null;
  const maxmemoryMi = parseMaxmemoryMi(maxmemory);
  if (maxmemoryMi === null) return null;

  // Defense in depth: callers validate the cap before persisting, but never
  // size beyond it even if an oversized value slips through.
  const cappedMi = Math.min(maxmemoryMi, MAX_VALKEY_MAXMEMORY_MI);

  return {
    memoryLimit: formatMi(valkeyMemoryLimitMi(maxmemory)),
    persistenceSize: formatMi(Math.max(1024, cappedMi * 4)),
  };
}
