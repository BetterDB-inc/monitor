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
  status?: { phase?: string; podIP?: string; podIPs?: Array<{ ip?: string }> };
};

const PAGE = 500;

const BINARY: Readonly<Record<string, number>> = {
  Ki: 2 ** 10,
  Mi: 2 ** 20,
  Gi: 2 ** 30,
  Ti: 2 ** 40,
  Pi: 2 ** 50,
  Ei: 2 ** 60,
};
const DECIMAL: Readonly<Record<string, number>> = { k: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18 };
// <number><suffix>: a binary suffix, a decimal one, or a decimal exponent.
// The milli suffix (`m`) is left out: a fraction of a byte is no memory limit.
const QUANTITY = /^\+?(\d+(?:\.\d*)?|\.\d+)(Ki|Mi|Gi|Ti|Pi|Ei|[kMGTPE]|[eE][+-]?\d+)?$/;

/** Bytes of a Kubernetes memory quantity (`768Mi`, `1G`, `805306368`, `1e9`), or null. */
export function parseMemoryQuantity(raw: unknown): number | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const match = QUANTITY.exec(String(raw).trim());
  if (!match) return null;
  const [, digits, suffix = ''] = match;
  const scale = BINARY[suffix] ?? DECIMAL[suffix] ?? (suffix ? Number(`1${suffix}`) : 1);
  // Kubernetes rounds a fractional byte count up.
  const bytes = Math.ceil(Number(digits) * scale);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
}

const memoryLimit = (resources: Resources | undefined) => parseMemoryQuantity(resources?.limits?.memory);

/**
 * The memory limit that bounds the server listening on `port` in the pod: the
 * limit of the container that names the port, or of the only container, and
 * the pod-level limit when it is lower or the only one. Null when the pod sets
 * none, or has several containers and none (or more than one) names the port:
 * the limit of a sidecar is not the server's.
 */
export function podMemoryLimit(pod: Pod, port: number): number | null {
  const containers = pod.spec?.containers ?? [];
  const serving = containers.filter((c) => (c.ports ?? []).some((p) => p.containerPort === port));
  const server = serving.length === 1 ? serving[0] : serving.length === 0 && containers.length === 1 ? containers[0] : null;
  const limits = [memoryLimit(server?.resources), memoryLimit(pod.spec?.resources)].filter((limit): limit is number => limit !== null);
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
