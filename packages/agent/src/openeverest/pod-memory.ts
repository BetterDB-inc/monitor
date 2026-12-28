import { KubeApiError } from './kube-client';
import type { KubeClient, KubeList, KubeObject } from './kube-client';
import type { DiscoveredNode } from './cluster-discovery';

// The memory limit of the pod each Valkey node runs in. Valkey reports the
// host's RAM as total_system_memory, not the limit of its container, so
// BetterDB cannot learn it from the server. It is read from the pod itself,
// not from an operator's resource, so it holds for whatever runs the pod.

interface Resources {
  limits?: Record<string, unknown>;
}

interface Container {
  name?: string;
  ports?: Array<{ containerPort?: number }>;
  resources?: Resources;
}

export type Pod = KubeObject & {
  spec?: { containers?: Container[]; resources?: Resources };
  status?: {
    phase?: string;
    podIP?: string;
    podIPs?: Array<{ ip?: string }>;
    containerStatuses?: Array<{ name?: string; resources?: Resources }>;
  };
};

const PAGE = 500;
// The read of a namespace's pods gives up after this long as a whole: a
// reconcile waits for it, and the limit is never needed to monitor.
export const POD_READ_TIMEOUT_MS = 3_000;
// A refused read (403) stands this long before the API is asked again: the
// permission is left out on purpose, and each request is a line in the audit log.
export const POD_READ_FORBIDDEN_RETRY_MS = 15 * 60_000;
// Any other failure stands this long, so the instances of a namespace share it too.
export const POD_READ_FAILED_RETRY_MS = 10_000;

const BINARY: Readonly<Record<string, bigint>> = {
  Ki: 1n << 10n,
  Mi: 1n << 20n,
  Gi: 1n << 30n,
  Ti: 1n << 40n,
  Pi: 1n << 50n,
  Ei: 1n << 60n,
};
// Powers of ten. The API server writes a limit that is not a whole number of
// bytes in milli, micro or nano units: 1.2Gi comes back as 1288490188800m.
const DECIMAL: Readonly<Record<string, number>> = { n: -9, u: -6, m: -3, k: 3, M: 6, G: 9, T: 12, P: 15, E: 18 };
// <number><suffix>: a binary suffix, a decimal one, or a decimal exponent.
const QUANTITY = /^\+?(\d+(?:\.\d*)?|\.\d+)(Ki|Mi|Gi|Ti|Pi|Ei|[numkMGTPE]|[eE][+-]?\d+)?$/;
// No memory limit takes a power of ten past this, either way.
const MAX_EXPONENT = 30;

/**
 * Bytes of a Kubernetes memory quantity (`768Mi`, `1G`, `805306368`, `1e9`,
 * `1288490188800m`), or null. A fraction of a byte is rounded up, as
 * Kubernetes does.
 */
export function parseMemoryQuantity(raw: unknown): number | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const match = QUANTITY.exec(String(raw).trim());
  if (!match) return null;
  const [, digits, suffix = ''] = match;
  const [whole, fraction = ''] = digits.split('.');
  // The power of ten of a decimal suffix or an exponent; none for a binary suffix or a bare number.
  const exponent = suffix in BINARY ? 0 : (DECIMAL[suffix] ?? Number(suffix.slice(1)));
  if (Math.abs(exponent) > MAX_EXPONENT) return null;
  // In whole numbers: a nano quantity of a few GiB is past what a double holds exactly.
  let numerator = BigInt(whole + fraction) * (BINARY[suffix] ?? 1n);
  let denominator = 10n ** BigInt(fraction.length);
  if (exponent > 0) numerator *= 10n ** BigInt(exponent);
  else denominator *= 10n ** BigInt(-exponent);
  const bytes = (numerator + denominator - 1n) / denominator;
  return bytes > 0n && bytes <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(bytes) : null;
}

const memoryQuantity = (resources: Resources | undefined) => resources?.limits?.memory;

/**
 * The quantities that bound the server listening on `port` in the pod: the
 * limit of the container that names the port, or of the only container, and
 * the pod-level limit. The container's is the one in the pod's status when it
 * is there: after a resize in place, that is what the kubelet applied. None
 * for a pod with several containers of which none (or more than one) names
 * the port: the limit of a sidecar is not the server's.
 */
function limitQuantities(pod: Pod, port: number): unknown[] {
  const containers = pod.spec?.containers ?? [];
  const serving = containers.filter((c) => (c.ports ?? []).some((p) => p.containerPort === port));
  const server = serving.length === 1 ? serving[0] : serving.length === 0 && containers.length === 1 ? containers[0] : null;
  const applied = server?.name ? (pod.status?.containerStatuses ?? []).find((status) => status.name === server.name) : undefined;
  return [memoryQuantity(applied?.resources) ?? memoryQuantity(server?.resources), memoryQuantity(pod.spec?.resources)].filter(
    (quantity) => quantity !== undefined && quantity !== null,
  );
}

/**
 * The memory limit that bounds the server listening on `port` in the pod: the
 * lower of its container's limit and the pod-level one. Null when the pod
 * sets none that can be read.
 */
export function podMemoryLimit(pod: Pod, port: number): number | null {
  const limits = limitQuantities(pod, port)
    .map(parseMemoryQuantity)
    .filter((limit): limit is number => limit !== null);
  return limits.length > 0 ? Math.min(...limits) : null;
}

// A finished pod keeps its IP in its status after another pod took it.
const finished = (pod: Pod) => pod.status?.phase === 'Succeeded' || pod.status?.phase === 'Failed';

/**
 * The pod a node runs in: the one with the node's IP, or, for a node dialled
 * by name, the one named like the first label of its hostname (a StatefulSet
 * pod behind a headless Service). Null when none or more than one matches.
 */
export function podOf(pods: readonly Pod[], node: DiscoveredNode): Pod | null {
  const live = pods.filter((pod) => !finished(pod));
  const byIp = live.filter((pod) => pod.status?.podIP === node.host || (pod.status?.podIPs ?? []).some((entry) => entry.ip === node.host));
  if (byIp.length > 0) return byIp.length === 1 ? byIp[0] : null;
  const name = (node.hostname || node.host).split('.')[0];
  const byName = live.filter((pod) => pod.metadata.name === name);
  return byName.length === 1 ? byName[0] : null;
}

export interface NodeMemoryLimits {
  /** Bytes per node id, for the nodes whose pod sets a limit. */
  limits: Map<string, number>;
  /** Each pod of a node with a limit that could not be read, and that quantity, sorted. */
  unreadable: string[];
}

/** The memory limit of each node's pod, among `pods`. */
export function nodeMemoryLimits(pods: readonly Pod[], nodes: DiscoveredNode[]): NodeMemoryLimits {
  const limits = new Map<string, number>();
  const unreadable = new Set<string>();
  for (const node of nodes) {
    const pod = podOf(pods, node);
    if (!pod) continue;
    const limit = podMemoryLimit(pod, node.port);
    if (limit !== null) limits.set(node.id, limit);
    for (const quantity of limitQuantities(pod, node.port)) {
      if (parseMemoryQuantity(quantity) === null) unreadable.add(`${pod.metadata.name} (${JSON.stringify(quantity)})`);
    }
  }
  return { limits, unreadable: Array.from(unreadable).sort() };
}

// What matching a node to its pod and reading its limit take, and no more: a
// pod also carries its environment, volumes and probes, and a namespace has
// many pods.
function trimmed(pod: Pod): Pod {
  const memory = (resources: Resources | undefined): Resources | undefined => {
    const quantity = memoryQuantity(resources);
    return quantity === undefined ? undefined : { limits: { memory: quantity } };
  };
  return {
    metadata: { name: pod.metadata.name },
    spec: {
      containers: (pod.spec?.containers ?? []).map((container) => ({
        name: container.name,
        ports: (container.ports ?? []).map((p) => ({ containerPort: p.containerPort })),
        resources: memory(container.resources),
      })),
      resources: memory(pod.spec?.resources),
    },
    status: {
      phase: pod.status?.phase,
      podIP: pod.status?.podIP,
      podIPs: (pod.status?.podIPs ?? []).map((entry) => ({ ip: entry.ip })),
      containerStatuses: (pod.status?.containerStatuses ?? []).map((status) => ({ name: status.name, resources: memory(status.resources) })),
    },
  };
}

export interface PodReaderOptions {
  /** False when the plugin is told not to read pods: the API is not asked, and no pod is found. */
  enabled: boolean;
  /** How long a read is reused before the namespace is listed again. */
  reuseMs: number;
}

interface Read {
  result: Promise<readonly Pod[]>;
  /** When the read ended; undefined while it is in flight. */
  endedAt?: number;
  /** For a failed read, how long the failure stands. */
  retryMs?: number;
}

/**
 * The pods of a namespace, read once for all the instances in it: every
 * instance would otherwise list the whole namespace on each rediscovery.
 * Callers that arrive during a read share it, and its result is reused for a
 * while.
 */
export class PodReader {
  private readonly reads = new Map<string, Read>();

  constructor(
    private readonly kube: KubeClient,
    private readonly options: PodReaderOptions,
  ) {}

  /**
   * The live pods of `namespace`, read at most `maxAgeMs` ago. Rejects when
   * they cannot be read; the caller decides what that means. A failure is
   * reused too, see POD_READ_FORBIDDEN_RETRY_MS and POD_READ_FAILED_RETRY_MS.
   */
  read(namespace: string, maxAgeMs = this.options.reuseMs): Promise<readonly Pod[]> {
    if (!this.options.enabled) return Promise.resolve([]);
    const now = Date.now();
    // Drops what is past its use, also for namespaces nobody asks about any more.
    for (const [key, read] of this.reads) {
      if (read.endedAt !== undefined && now - read.endedAt >= (read.retryMs ?? this.options.reuseMs)) this.reads.delete(key);
    }
    const last = this.reads.get(namespace);
    if (last && (last.endedAt === undefined || last.retryMs !== undefined || now - last.endedAt < maxAgeMs)) return last.result;

    const read: Read = { result: this.list(namespace) };
    read.result.then(
      () => {
        read.endedAt = Date.now();
      },
      (err) => {
        read.endedAt = Date.now();
        read.retryMs = err instanceof KubeApiError && err.status === 403 ? POD_READ_FORBIDDEN_RETRY_MS : POD_READ_FAILED_RETRY_MS;
      },
    );
    this.reads.set(namespace, read);
    return read.result;
  }

  private async list(namespace: string): Promise<Pod[]> {
    const deadline = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`the pods of ${namespace} were not read within ${POD_READ_TIMEOUT_MS / 1000}s`));
        deadline.abort();
      }, POD_READ_TIMEOUT_MS);
    });
    try {
      return await Promise.race([this.pages(namespace, deadline.signal), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async pages(namespace: string, signal: AbortSignal): Promise<Pod[]> {
    const pods: Pod[] = [];
    let next: string | undefined;
    do {
      const page = await this.kube.get<KubeList<Pod>>(
        `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods?limit=${PAGE}${next ? `&continue=${encodeURIComponent(next)}` : ''}`,
        signal,
      );
      for (const pod of page.items ?? []) {
        if (!finished(pod)) pods.push(trimmed(pod));
      }
      next = page.metadata?.continue || undefined;
    } while (next && !signal.aborted);
    return pods;
  }
}
