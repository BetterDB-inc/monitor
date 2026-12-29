import { promises as dns } from 'dns';
import { isIP } from 'net';
import { Logger } from '@nestjs/common';
import type { DatabaseConnectionConfig } from '@betterdb/shared';
import { dialsDataNodes } from '@app/connections/data-node-reach';
import type { MemoryLimitSource } from '@app/connections/memory-limit';
import { normalizeIp, splitHostPort } from '../../anomaly-detection/topology-targets';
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
// Each limit is kept up to this share of its time shorter or longer, so nodes read together are
// not all read again together.
export const POD_LIMIT_JITTER = 0.1;
export const POD_LIMIT_MAX_ENTRIES = 5_000;
// Nodes whose pods are read at the same time. The others wait their turn.
export const POD_LIMIT_MAX_READS = 4;
// A cause that lasts is said again after this long.
export const POD_LIMIT_SAY_AGAIN_MS = 60 * 60_000;
export const POD_LIMIT_MAX_CAUSES = 1_000;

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

interface EndpointSlice {
  // The ports the pods listen on, not the Service's own.
  ports?: { port?: number }[];
  endpoints?: { addresses?: string[]; conditions?: { ready?: boolean } }[];
}

const BINARY: Record<string, bigint> = {
  Ki: 2n ** 10n,
  Mi: 2n ** 20n,
  Gi: 2n ** 30n,
  Ti: 2n ** 40n,
  Pi: 2n ** 50n,
  Ei: 2n ** 60n,
};
// As powers of ten. The sub-units are what the API writes for a limit that is not a whole number
// of bytes: 1.2Gi comes back as 1288490188800m.
const DECIMAL: Record<string, number> = {
  n: -9,
  u: -6,
  m: -3,
  '': 0,
  k: 3,
  M: 6,
  G: 9,
  T: 12,
  P: 15,
  E: 18,
};
const QUANTITY = /^(\d+(?:\.\d*)?|\.\d+)(Ki|Mi|Gi|Ti|Pi|Ei|[numkMGTPE]|[eE][+-]?\d{1,3})?$/;

// A Kubernetes memory quantity in bytes, rounded up to whole bytes as Kubernetes does. Null for
// anything that is not a positive amount of bytes a number holds exactly.
export function parseMemoryQuantity(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  if (typeof raw !== 'string') return null;
  const match = QUANTITY.exec(raw.trim());
  if (!match) return null;
  const [whole, fraction = ''] = match[1].split('.');
  const suffix = match[2] ?? '';
  // In whole numbers: a float does not hold the 19 digits of 1325607081423667200n.
  let amount = BigInt(whole + fraction);
  let power = -fraction.length;
  const binary = BINARY[suffix];
  if (binary !== undefined) amount *= binary;
  else power += /^[eE]/.test(suffix) ? Number(suffix.slice(1)) : DECIMAL[suffix];
  const scale = 10n ** BigInt(Math.abs(power));
  const bytes = power < 0 ? (amount + scale - 1n) / scale : amount * scale;
  return bytes > 0n && bytes <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(bytes) : null;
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
// apart by the port. Null when the pod has no memory limit, or it has several containers, none
// declares the port, and the pod has no limit of its own.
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
  // Which container runs the node is not known: only the pod's own limit holds for all of them.
  return {
    limit: podLevel === null ? null : { bytes: podLevel, container: null },
    matched: false,
  };
}

// The Service a name stands for in the cluster's DNS: `name` in BetterDB's own namespace,
// `name.namespace`, or `name.namespace.svc` with any cluster domain after it. Null for a name
// that cannot be a Service's.
export function serviceOf(
  host: string,
  ownNamespace: string | null,
): { name: string; namespace: string } | null {
  const [name, namespace = ownNamespace, kind = 'svc'] =
    host.toLowerCase().replace(/\.$/, '').split('.');
  return name && namespace && kind === 'svc' ? { name, namespace } : null;
}

const running = (pod: PodObject) =>
  pod.status?.phase === 'Running' && pod.metadata?.deletionTimestamp === undefined;

const ipsOf = (pod: PodObject) => [
  ...(pod.status?.podIPs ?? []).flatMap((each) => (each.ip ? [each.ip] : [])),
  ...(pod.status?.podIP ? [pod.status.podIP] : []),
];

// Whether every one of these addresses is one of the pods'.
const ipsCovered = (pods: PodObject[], ips: string[]) => {
  const known = new Set(pods.flatMap(ipsOf));
  return ips.every((ip) => known.has(ip));
};

// Where the pods of a namespace are listed, and how a log line names it.
const podsOf = (namespace: string) => ({
  where: `namespace ${namespace}`,
  path: `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods`,
});

// One limit for the pods that answer at the node's address. A name that stands for several
// pods (a Service) has a limit only when they all have the same one. `port` is the one the node
// listens on in its pod, which behind a Service may differ from pod to pod.
export function limitAmong(
  pods: PodObject[],
  port: number | ((pod: PodObject) => number),
): PodMemoryLimit | null {
  const portOf = typeof port === 'number' ? () => port : port;
  const judged = pods.filter(running).map((pod) => ({ pod, ...podLimitFor(pod, portOf(pod)) }));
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
  random?: () => number;
  log?: (message: string) => void;
}

interface Entry {
  // When the limit is read again.
  until: number;
  limit: PodMemoryLimit | null;
}

const resolveHost = async (host: string): Promise<string[]> =>
  (await dns.lookup(host, { all: true })).map((each) => each.address);

const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

// The kind of a failure, so that a missing Role is told from an outage in the same place.
function kindOf(err: unknown): string {
  if (err instanceof KubeApiError) return String(err.status);
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : err instanceof Error ? err.name : 'error';
}

// Oldest first: what was added first goes once the map holds more than `max`.
function dropOldest(map: Map<string, unknown>, max: number): void {
  for (const oldest of map.keys()) {
    if (map.size <= max) break;
    map.delete(oldest);
  }
}

export class PodMemoryLimitService {
  private readonly kube: Pick<KubePort, 'get'>;
  private readonly scope: PodLimitScope;
  private readonly ownNamespace: () => string | null;
  private readonly resolve: (host: string) => Promise<string[]>;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly log: (message: string) => void;
  private readonly entries = new Map<string, Entry>();
  private readonly reading = new Map<string, Promise<PodMemoryLimit | null>>();
  // Reads that wait for one of the POD_LIMIT_MAX_READS turns.
  private readonly waiting: (() => void)[] = [];
  private turns = 0;
  // When each cause was last logged, by place and kind of failure, so a missing Role is said
  // once and not on every read, and is still said after an outage in the same place.
  private readonly said = new Map<string, number>();
  private outside = false;

  constructor(deps: PodMemoryLimitDeps = {}) {
    const logger = new Logger(PodMemoryLimitService.name);
    this.kube = deps.kube ?? new InClusterKubeClient(deps.env);
    this.ownNamespace = deps.ownNamespace ?? inClusterNamespace;
    this.scope = podLimitScope(deps.env ?? process.env, this.ownNamespace);
    this.resolve = deps.resolve ?? resolveHost;
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
    this.log = deps.log ?? ((message) => logger.log(message));
  }

  // The limit last read for the node, without waiting: undefined while none was read yet. A read
  // is started when there is none or it is old, so a poll is never held by the Kubernetes API.
  peek(host: string, port: number): PodMemoryLimit | null | undefined {
    if (this.scope.kind === 'off' || this.outside) return null;
    const key = `${host}:${port}`;
    const entry = this.entries.get(key);
    if (!entry || this.stale(entry)) {
      // Nobody waits for this read, and a rejection nobody handles stops the API.
      this.limitOf(host, port).catch((err) => this.sayUnread(key, err));
    }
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
    const known = entry?.limit ?? null;
    const read = this.inTurn(() => this.read(host, port))
      // An answer that cannot be read is a failed read: remembered, and tried again later.
      .catch((err) => {
        this.sayUnread(key, err);
        return { ok: false, limit: null };
      })
      .then((result) => {
        // A failed read keeps the limit read before it: the pod did not lose its limit.
        const limit = result.ok ? result.limit : known;
        // No pod where one had a limit is often a restart: it is looked for again soon.
        const settled = result.ok && (limit !== null || known === null);
        this.remember(key, limit, settled ? POD_LIMIT_TTL_MS : POD_LIMIT_RETRY_MS);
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
    return this.now() >= entry.until;
  }

  private remember(key: string, limit: PodMemoryLimit | null, ttl: number): void {
    const spread = ttl * POD_LIMIT_JITTER * (2 * this.random() - 1);
    this.entries.delete(key);
    this.entries.set(key, { until: this.now() + Math.round(ttl + spread), limit });
    // Nodes that left are dropped once the map is full.
    dropOldest(this.entries, POD_LIMIT_MAX_ENTRIES);
  }

  // Runs the read when one of the turns is free, so a burst of new nodes does not ask the
  // Kubernetes API for all of them at once.
  private async inTurn<T>(read: () => Promise<T>): Promise<T> {
    if (this.turns < POD_LIMIT_MAX_READS) this.turns++;
    else await new Promise<void>((next) => this.waiting.push(next));
    try {
      return await read();
    } finally {
      // The turn goes straight to the read that waited longest, if any.
      const next = this.waiting.shift();
      if (next) next();
      else this.turns--;
    }
  }

  // Logs a cause once, and again only after `again`.
  private once(cause: string, message: string, again = POD_LIMIT_SAY_AGAIN_MS): void {
    const last = this.said.get(cause);
    if (last !== undefined && this.now() - last < again) return;
    this.said.delete(cause);
    this.said.set(cause, this.now());
    dropOldest(this.said, POD_LIMIT_MAX_CAUSES);
    this.log(message);
  }

  private sayUnread(key: string, err: unknown): void {
    this.once(
      `pod:${kindOf(err)}`,
      `Could not read the pod at ${key}, so its memory limit is not read: ${reasonOf(err)}`,
    );
  }

  private async read(
    host: string,
    port: number,
  ): Promise<{ ok: boolean; limit: PodMemoryLimit | null }> {
    let ips: string[];
    try {
      ips = isIP(host) ? [host] : await this.resolve(host);
    } catch (err) {
      this.once(
        `dns:${host}:${kindOf(err)}`,
        `Could not resolve ${host}, so its pod's memory limit is not read: ${reasonOf(err)}`,
      );
      return { ok: false, limit: null };
    }
    const paths =
      this.scope.kind === 'cluster'
        ? [{ where: 'every namespace', path: '/api/v1/pods' }]
        : this.scope.kind === 'namespaces'
          ? this.scope.namespaces.map((namespace) => podsOf(namespace))
          : [];
    const direct = await this.podsAt(ips, paths);
    if (this.outside) return { ok: false, limit: null };
    let { ok, refused } = direct;
    let limit = limitAmong(direct.pods, port);
    let found = direct.pods.length > 0;
    // The address of no pod: the name of a ClusterIP Service resolves to the Service's own IP.
    if (!found && !isIP(host)) {
      const behind = await this.podsBehind(host, port);
      if (behind) {
        ok = ok && behind.ok;
        refused = refused || behind.refused;
        limit = limitAmong(behind.pods, behind.portOf);
        found = behind.found;
      }
    }
    // Its pod is elsewhere, or no pod's.
    if (!found && ok && !refused && !isIP(host)) {
      this.once(
        `service:${host}`,
        `${host} resolves to ${ips.join(', ')}, which is the address of no pod and of no Service with pods in ${paths.map(({ where }) => where).join(', ')}. ` +
          (this.scope.kind === 'namespaces'
            ? 'If its pod is in another namespace, list that one in POD_MEMORY_LIMIT_NAMESPACES (podMemoryLimits.namespaces in the Helm chart). '
            : '') +
          "Otherwise set the connection's memory limit instead. A server that is not a pod needs neither.",
        Infinity,
      );
    }
    // A limit found is the answer whatever else failed; none found while a place could not be
    // read is not known to be none.
    return { ok: ok || limit !== null, limit };
  }

  // The pods with one of these IPs in the places given, each once.
  private async podsAt(
    ips: string[],
    places: { where: string; path: string }[],
  ): Promise<{ ok: boolean; refused: boolean; pods: PodObject[] }> {
    const pods: PodObject[] = [];
    let ok = true;
    let refused = false;
    for (const { where, path } of places) {
      for (const ip of new Set(ips)) {
        // One pod per answer, not the namespace: the API filters by the pod's IP. With
        // resourceVersion=0 it answers from its cache, a moment old, and does not ask etcd.
        const query = `${path}?fieldSelector=${encodeURIComponent(`status.podIP=${ip}`)}&resourceVersion=0`;
        const list = await this.list<PodObject>(query, 'pods', where);
        pods.push(...list.items);
        ok = ok && list.ok;
        refused = refused || list.refused;
        // The same refusal or outage answers every other IP of this place.
        if (!list.ok || list.refused) break;
      }
      if (this.outside) break;
    }
    const seen = new Set<string>();
    const matching = pods.filter((pod) => {
      const id = `${pod.metadata?.namespace}/${pod.metadata?.name}`;
      if (seen.has(id) || !ipsOf(pod).some((ip) => ips.includes(ip))) return false;
      seen.add(id);
      return true;
    });
    return { ok, refused, pods: matching };
  }

  // The ready pods of the Service with this name, and the port each listens on for it. Null when
  // the name is no Service's or its namespace is not one BetterDB looks in.
  private async podsBehind(
    host: string,
    port: number,
  ): Promise<{
    ok: boolean;
    refused: boolean;
    found: boolean;
    pods: PodObject[];
    portOf: (pod: PodObject) => number;
  } | null> {
    const service = serviceOf(host, this.ownNamespace());
    if (!service || !this.looksIn(service.namespace)) return null;
    const { where, path } = podsOf(service.namespace);
    const slices = await this.list<EndpointSlice>(
      `/apis/discovery.k8s.io/v1/namespaces/${encodeURIComponent(service.namespace)}/endpointslices` +
        `?labelSelector=${encodeURIComponent(`kubernetes.io/service-name=${service.name}`)}&resourceVersion=0`,
      'endpointslices',
      where,
    );
    const ports = new Map<string, number>();
    for (const slice of slices.items) {
      // A slice names the pods' port. Of several it is not known which one the Service's port
      // leads to, so the container is told apart by the port of the connection, if at all.
      const [only, ...others] = slice.ports ?? [];
      const target = others.length === 0 && only?.port ? only.port : port;
      for (const endpoint of slice.endpoints ?? []) {
        if (endpoint.conditions?.ready === false) continue;
        for (const ip of endpoint.addresses ?? []) ports.set(ip, target);
      }
    }
    const read = await this.podsAt([...ports.keys()], [{ where, path }]);
    return {
      ok: slices.ok && read.ok,
      refused: slices.refused || read.refused,
      // A Service without a ready pod, as during a restart, is still the right name.
      found: slices.items.length > 0,
      // An endpoint that is no pod's is a server whose limit is not known.
      pods: ipsCovered(read.pods, [...ports.keys()]) ? read.pods : [],
      portOf: (pod) => ipsOf(pod).flatMap((ip) => ports.get(ip) ?? [])[0] ?? port,
    };
  }

  private looksIn(namespace: string): boolean {
    return (
      this.scope.kind === 'cluster' ||
      (this.scope.kind === 'namespaces' && this.scope.namespaces.includes(namespace))
    );
  }

  // One list call. A missing Role is an answer (`refused`, still `ok`): it is not asked for again
  // every minute. Anything else may pass, also a token the API does not take (401).
  private async list<T>(
    path: string,
    what: 'pods' | 'endpointslices',
    where: string,
  ): Promise<{ ok: boolean; refused: boolean; items: T[] }> {
    try {
      const list = await this.kube.get<{ items?: T[] }>(path);
      return { ok: true, refused: false, items: list.items ?? [] };
    } catch (err) {
      if (err instanceof KubeNotInClusterError) {
        this.outside = true;
        this.once('outside', `Pod memory limits are not read: ${err.message}`);
        return { ok: false, refused: false, items: [] };
      }
      const forbidden = err instanceof KubeApiError && err.status === 403;
      const unread =
        what === 'pods'
          ? 'the memory limit of pods there is not read'
          : 'the pods behind a Service there are not found';
      this.once(
        `read:${what}:${where}:${kindOf(err)}`,
        forbidden
          ? `BetterDB may not list ${what} in ${where} (Kubernetes API 403), so ${unread}. The Helm chart grants it with podMemoryLimits.`
          : `Could not list ${what} in ${where}, so ${unread}: ${reasonOf(err)}`,
      );
      return { ok: forbidden, refused: forbidden, items: [] };
    }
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
      if (!config || !dialsDataNodes(config) || config.sshTunnel?.enabled) return null;
      const node = splitHostPort(nodeAddr);
      // A link-local address with a zone is no pod's, and normalizeIp does not take one.
      if (!node || node.host.includes('%')) return null;
      // The address as a pod has it: without brackets, an IPv6 one in its short form.
      return pods.peek(normalizeIp(node.host), node.port)?.bytes ?? null;
    },
  };
}
