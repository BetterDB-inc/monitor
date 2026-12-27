import { promises as dns } from 'dns';
import { isIP } from 'net';
import { Logger } from '@nestjs/common';
import type { DatabaseConnectionConfig } from '@betterdb/shared';
import { dialsDataNodes } from '@app/connections/data-node-reach';
import type { MemoryLimitSource } from '@app/connections/memory-limit';
import {
  InClusterKubeClient,
  KubeApiError,
  KubeNotInClusterError,
  inClusterNamespace,
  type KubePort,
} from './kube-client';

// The memory limit of the pod a monitored node runs in, read from the Kubernetes API as
// BetterDB's own ServiceAccount. Valkey reports the host's RAM as total_system_memory, also in
// a container, so the limit that gets the server killed has to come from the pod. Pods only,
// never an operator's resources: every operator, chart or StatefulSet ends as a pod.
//
// Never required: outside a pod, without the RBAC, or when the API does not answer, the limit
// is null and the caller keeps what it had.

export const POD_LIMIT_TTL_MS = 5 * 60_000;
// A read that failed is tried again sooner than one that answered.
export const POD_LIMIT_RETRY_MS = 60_000;
export const POD_LIMIT_MAX_ENTRIES = 5_000;

export interface PodMemoryLimit {
  bytes: number;
  namespace: string;
  pod: string;
  // Null when the limit is the pod's own (spec.resources), not a container's.
  container: string | null;
}

export type PodLimitScope =
  | { kind: 'off' }
  | { kind: 'cluster' }
  | { kind: 'namespaces'; namespaces: string[] };

interface ContainerSpec {
  name?: string;
  ports?: { containerPort?: number }[];
  resources?: { limits?: Record<string, string | number> };
}

interface PodObject {
  metadata?: { name?: string; namespace?: string; deletionTimestamp?: string };
  spec?: {
    hostNetwork?: boolean;
    containers?: ContainerSpec[];
    resources?: { limits?: Record<string, string | number> };
  };
  status?: {
    phase?: string;
    podIPs?: { ip?: string }[];
    podIP?: string;
    containerStatuses?: {
      name?: string;
      resources?: { limits?: Record<string, string | number> };
    }[];
  };
}

const BINARY: Record<string, number> = {
  Ki: 2 ** 10,
  Mi: 2 ** 20,
  Gi: 2 ** 30,
  Ti: 2 ** 40,
  Pi: 2 ** 50,
  Ei: 2 ** 60,
};
const DECIMAL: Record<string, number> = {
  '': 1,
  k: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
  P: 1e15,
  E: 1e18,
};
const QUANTITY = /^(\d+(?:\.\d*)?|\.\d+)(Ki|Mi|Gi|Ti|Pi|Ei|[kMGTPE]|[eE][+-]?\d+)?$/;

// A Kubernetes memory quantity in bytes, rounded up as the kubelet does. Null for anything that
// is not a whole positive amount of bytes: the sub-unit suffixes (m, u, n) are not memory.
export function parseMemoryQuantity(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  if (typeof raw !== 'string') return null;
  const match = QUANTITY.exec(raw.trim());
  if (!match) return null;
  const suffix = match[2] ?? '';
  const factor = /^[eE]/.test(suffix)
    ? 10 ** Number(suffix.slice(1))
    : (BINARY[suffix] ?? DECIMAL[suffix]);
  const bytes = Math.ceil(Number(match[1]) * factor);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
}

const disabled = (raw: string | undefined) =>
  ['false', '0', 'no', 'off'].includes((raw ?? '').trim().toLowerCase());

// POD_MEMORY_LIMIT_LOOKUP switches the lookup off; POD_MEMORY_LIMIT_NAMESPACES names where pods
// are looked for: `*` for every namespace, a comma-separated list, or unset for the namespace
// BetterDB's own pod runs in.
export function podLimitScope(
  env: NodeJS.ProcessEnv,
  ownNamespace: () => string | null,
): PodLimitScope {
  if (disabled(env.POD_MEMORY_LIMIT_LOOKUP)) return { kind: 'off' };
  const names = (env.POD_MEMORY_LIMIT_NAMESPACES ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
  if (names.includes('*')) return { kind: 'cluster' };
  if (names.length > 0) return { kind: 'namespaces', namespaces: [...new Set(names)] };
  const own = ownNamespace();
  return own ? { kind: 'namespaces', namespaces: [own] } : { kind: 'off' };
}

const memoryOf = (limits: Record<string, string | number> | undefined) =>
  parseMemoryQuantity(limits?.memory);

// What the kubelet applied wins over the spec: after an in-place resize the status is the limit
// the container runs under.
function containerLimit(pod: PodObject, container: ContainerSpec): number | null {
  const applied = pod.status?.containerStatuses?.find((status) => status.name === container.name);
  return memoryOf(applied?.resources?.limits) ?? memoryOf(container.resources?.limits);
}

// The limit the node at `port` runs under in this pod: `matched` says its container was told
// apart by the port. Null when the pod has no memory limit, or more than one container has one
// and none declares the port.
export function podLimitFor(
  pod: PodObject,
  port: number,
): { limit: Omit<PodMemoryLimit, 'namespace' | 'pod'> | null; matched: boolean } {
  const containers = pod.spec?.containers ?? [];
  const podLevel = memoryOf(pod.spec?.resources?.limits);
  const within = (bytes: number | null) =>
    bytes === null ? podLevel : podLevel === null ? bytes : Math.min(bytes, podLevel);
  const pick = (container: ContainerSpec) => {
    const own = containerLimit(pod, container);
    const bytes = within(own);
    if (bytes === null) return null;
    return { bytes, container: own !== null && bytes === own ? (container.name ?? null) : null };
  };

  const byPort = containers.filter((container) =>
    (container.ports ?? []).some((each) => each.containerPort === port),
  );
  if (byPort.length === 1) return { limit: pick(byPort[0]), matched: true };
  if (byPort.length > 1) return { limit: null, matched: true };
  // On the host's network every pod of the host has this IP: without the port it is not known
  // to be the node's pod at all.
  if (pod.spec?.hostNetwork) return { limit: null, matched: false };
  if (containers.length === 1) return { limit: pick(containers[0]), matched: false };
  const limited = containers.filter((container) => containerLimit(pod, container) !== null);
  if (limited.length === 0) {
    return {
      limit: podLevel === null ? null : { bytes: podLevel, container: null },
      matched: false,
    };
  }
  return { limit: null, matched: false };
}

const running = (pod: PodObject) =>
  pod.status?.phase === 'Running' && pod.metadata?.deletionTimestamp === undefined;

const ipsOf = (pod: PodObject) => [
  ...(pod.status?.podIPs ?? []).flatMap((each) => (each.ip ? [each.ip] : [])),
  ...(pod.status?.podIP ? [pod.status.podIP] : []),
];

// One limit for the pods that answer at the node's address. A name that resolves to several
// pods (a headless Service) has a limit only when they all have the same one.
export function limitAmong(pods: PodObject[], port: number): PodMemoryLimit | null {
  const judged = pods.filter(running).map((pod) => ({ pod, ...podLimitFor(pod, port) }));
  const byPort = judged.filter((each) => each.matched);
  const considered = byPort.length > 0 ? byPort : judged;
  const [first] = considered;
  if (!first?.limit) return null;
  if (considered.some((each) => each.limit?.bytes !== first.limit?.bytes)) return null;
  return {
    ...first.limit,
    namespace: first.pod.metadata?.namespace ?? '',
    pod: first.pod.metadata?.name ?? '',
  };
}

export interface PodMemoryLimitDeps {
  kube?: Pick<KubePort, 'get'>;
  env?: NodeJS.ProcessEnv;
  ownNamespace?: () => string | null;
  resolve?: (host: string) => Promise<string[]>;
  now?: () => number;
  log?: (message: string) => void;
}

interface Entry {
  at: number;
  // False when the read failed in a way that may pass: it is tried again sooner.
  ok: boolean;
  limit: PodMemoryLimit | null;
}

const resolveHost = async (host: string): Promise<string[]> =>
  (await dns.lookup(host, { all: true })).map((each) => each.address);

export class PodMemoryLimitService {
  private readonly kube: Pick<KubePort, 'get'>;
  private readonly scope: PodLimitScope;
  private readonly resolve: (host: string) => Promise<string[]>;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly entries = new Map<string, Entry>();
  private readonly reading = new Map<string, Promise<PodMemoryLimit | null>>();
  // Causes already logged, so a missing Role is said once and not on every read. A cause is
  // said again once the read it broke has worked in between.
  private readonly said = new Set<string>();
  private outside = false;

  constructor(deps: PodMemoryLimitDeps = {}) {
    const logger = new Logger(PodMemoryLimitService.name);
    this.kube = deps.kube ?? new InClusterKubeClient(deps.env);
    this.scope = podLimitScope(deps.env ?? process.env, deps.ownNamespace ?? inClusterNamespace);
    this.resolve = deps.resolve ?? resolveHost;
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? ((message) => logger.log(message));
  }

  // The limit last read for the node, without waiting: undefined while none was read yet. A read
  // is started when there is none or it is old, so a poll is never held by the Kubernetes API.
  peek(host: string, port: number): PodMemoryLimit | null | undefined {
    if (this.scope.kind === 'off' || this.outside) return null;
    const entry = this.entries.get(`${host}:${port}`);
    if (!entry || this.stale(entry)) void this.limitOf(host, port);
    return entry?.limit;
  }

  // The memory limit of the pod the node at host:port runs in, or null: no such pod where
  // BetterDB may look, no limit on it, or the Kubernetes API could not be asked. Never throws.
  async limitOf(host: string, port: number): Promise<PodMemoryLimit | null> {
    if (this.scope.kind === 'off' || this.outside) return null;
    const key = `${host}:${port}`;
    const entry = this.entries.get(key);
    if (entry && !this.stale(entry)) return entry.limit;
    const inFlight = this.reading.get(key);
    if (inFlight) return inFlight;
    const read = this.read(host, port)
      .then((result) => {
        // A failed read keeps the limit read before it: the pod did not lose its limit.
        const limit = result.ok ? result.limit : (entry?.limit ?? null);
        this.remember(key, { at: this.now(), ok: result.ok, limit });
        return limit;
      })
      .finally(() => this.reading.delete(key));
    this.reading.set(key, read);
    return read;
  }

  forget(host: string, port: number): void {
    this.entries.delete(`${host}:${port}`);
  }

  private stale(entry: Entry): boolean {
    return this.now() - entry.at >= (entry.ok ? POD_LIMIT_TTL_MS : POD_LIMIT_RETRY_MS);
  }

  private remember(key: string, entry: Entry): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
    // Oldest first: nodes that left are dropped once the map is full.
    for (const oldest of this.entries.keys()) {
      if (this.entries.size <= POD_LIMIT_MAX_ENTRIES) break;
      this.entries.delete(oldest);
    }
  }

  private once(cause: string, message: string): void {
    if (this.said.has(cause)) return;
    this.said.add(cause);
    this.log(message);
  }

  private async read(
    host: string,
    port: number,
  ): Promise<{ ok: boolean; limit: PodMemoryLimit | null }> {
    let ips: string[];
    try {
      ips = isIP(host) ? [host] : await this.resolve(host);
      this.said.delete(`dns:${host}`);
    } catch (err) {
      this.once(
        `dns:${host}`,
        `Could not resolve ${host}, so its pod's memory limit is not read: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { ok: false, limit: null };
    }
    const paths =
      this.scope.kind === 'cluster'
        ? [{ where: 'every namespace', path: '/api/v1/pods' }]
        : this.scope.kind === 'namespaces'
          ? this.scope.namespaces.map((namespace) => ({
              where: `namespace ${namespace}`,
              path: `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods`,
            }))
          : [];
    const pods: PodObject[] = [];
    // A refusal is an answer: a missing Role is not asked for again every minute.
    let ok = true;
    for (const { where, path } of paths) {
      for (const ip of new Set(ips)) {
        // One pod per answer, not the namespace: the API filters by the pod's IP.
        const query = `${path}?fieldSelector=${encodeURIComponent(`status.podIP=${ip}`)}`;
        try {
          const list = await this.kube.get<{ items?: PodObject[] }>(query);
          pods.push(...(list.items ?? []));
          this.said.delete(`read:${where}`);
        } catch (err) {
          if (err instanceof KubeNotInClusterError) {
            this.outside = true;
            this.once('outside', `Pod memory limits are not read: ${err.message}`);
            return { ok: false, limit: null };
          }
          const refused = err instanceof KubeApiError && (err.status === 401 || err.status === 403);
          if (!refused) ok = false;
          this.once(
            `read:${where}`,
            refused
              ? `BetterDB may not list pods in ${where} (Kubernetes API ${(err as KubeApiError).status}), so the memory limit of pods there is not read. The Helm chart grants it with podMemoryLimits.`
              : `Could not list pods in ${where}, so the memory limit of pods there is not read: ${err instanceof Error ? err.message : String(err)}`,
          );
          // The same refusal or outage answers every other IP of this place.
          break;
        }
      }
    }
    const seen = new Set<string>();
    const matching = pods.filter((pod) => {
      const id = `${pod.metadata?.namespace}/${pod.metadata?.name}`;
      if (seen.has(id) || !ipsOf(pod).some((ip) => ips.includes(ip))) return false;
      seen.add(id);
      return true;
    });
    const limit = limitAmong(matching, port);
    // A limit found is the answer whatever else failed; none found while a place could not be
    // read is not known to be none.
    return { ok: ok || limit !== null, limit };
  }
}

/**
 * The pod lookup as a source of the limit a connection's memory checks divide by. Only for a
 * connection BetterDB dials itself: a node behind an agent has an address in another network,
 * where the same IP may be another pod here. Asked on every poll, so it never waits.
 */
export function podMemoryLimitSource(
  pods: Pick<PodMemoryLimitService, 'peek'>,
  configOf: (connectionId: string) => DatabaseConnectionConfig | null,
): MemoryLimitSource {
  return {
    limitBytes(connectionId, nodeAddr) {
      const config = configOf(connectionId);
      if (!config || !dialsDataNodes(config) || config.sshTunnel) return null;
      const at = nodeAddr.lastIndexOf(':');
      const port = Number(nodeAddr.slice(at + 1));
      if (at <= 0 || !Number.isInteger(port)) return null;
      return pods.peek(nodeAddr.slice(0, at), port)?.bytes ?? null;
    },
  };
}
