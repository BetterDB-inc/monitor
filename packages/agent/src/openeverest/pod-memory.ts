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

/**
 * The pod a node runs in: the one with the node's IP, or, for a node dialled
 * by name, the one named like the first label of its hostname (a StatefulSet
 * pod behind a headless Service). Null when none or more than one matches.
 */
export function podOf(pods: Pod[], node: DiscoveredNode): Pod | null {
  // A finished pod keeps its IP in its status after another pod took it.
  const live = pods.filter((pod) => pod.status?.phase !== 'Succeeded' && pod.status?.phase !== 'Failed');
  const byIp = live.filter((pod) => pod.status?.podIP === node.host || (pod.status?.podIPs ?? []).some((entry) => entry.ip === node.host));
  if (byIp.length > 0) return byIp.length === 1 ? byIp[0] : null;
  const name = (node.hostname || node.host).split('.')[0];
  const byName = live.filter((pod) => pod.metadata.name === name);
  return byName.length === 1 ? byName[0] : null;
}

/**
 * Memory limit in bytes per node id, for the nodes whose pod sets one. One
 * list of the namespace's pods serves every node. Throws when the pods cannot
 * be read; the caller decides what that means.
 */
export async function readPodMemoryLimits(kube: KubeClient, namespace: string, nodes: DiscoveredNode[]): Promise<Map<string, number>> {
  const pods: Pod[] = [];
  let next: string | undefined;
  do {
    const page = await kube.get<KubeList<Pod>>(
      `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods?limit=${PAGE}${next ? `&continue=${encodeURIComponent(next)}` : ''}`,
    );
    pods.push(...(page.items ?? []));
    next = page.metadata?.continue || undefined;
  } while (next);

  const limits = new Map<string, number>();
  for (const node of nodes) {
    const pod = podOf(pods, node);
    const limit = pod ? podMemoryLimit(pod, node.port) : null;
    if (limit !== null) limits.set(node.id, limit);
  }
  return limits;
}
