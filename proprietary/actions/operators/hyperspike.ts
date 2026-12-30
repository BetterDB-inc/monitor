import type {
  ConnectionManagedBy,
  OperatorApplies,
  OperatorCondition,
  OperatorDriftEntry,
  OperatorDriftStatus,
} from '@betterdb/shared';
import { driftParameterOf } from '../kinds/config-drift';
import { extraConfigValue } from './extra-config';
import { KubeApiError, KubeNotInClusterError, KubeUnreachableError } from './kube-client';

// The hyperspike valkey-operator (github.com/hyperspike/valkey-operator), hyperspike.io/v1
// kind Valkey. Behaviour noted here was observed on v0.5.4 on kind. The CR outputs it was
// checked against are in proprietary/actions/__tests__/fixtures/hyperspike/.

export const HYPERSPIKE_GROUP = 'hyperspike.io';

// The directives the operator applies with CONFIG SET when extraConfig adds one or changes its
// value (internal/resources/liveconfig.go). The table is the same from v0.5.0, the first
// release that applies any live, to v0.5.4. Drift reporting (status.configDrift) came in
// v0.5.3. A release after the last one listed may have changed the table.
const LIVE_V050 = [
  'active-expire-effort',
  'activedefrag',
  'busy-reply-threshold',
  'client-query-buffer-limit',
  'hash-max-listpack-entries',
  'hash-max-listpack-value',
  'hz',
  'latency-monitor-threshold',
  'lazyfree-lazy-eviction',
  'lazyfree-lazy-expire',
  'lazyfree-lazy-server-del',
  'lazyfree-lazy-user-del',
  'lazyfree-lazy-user-flush',
  'list-max-listpack-size',
  'maxclients',
  'maxmemory',
  'maxmemory-eviction-tenacity',
  'maxmemory-policy',
  'maxmemory-samples',
  'notify-keyspace-events',
  'proto-max-bulk-len',
  'repl-backlog-size',
  'set-max-intset-entries',
  'set-max-listpack-entries',
  'slowlog-log-slower-than',
  'slowlog-max-len',
  'tcp-keepalive',
  'timeout',
  'zset-max-listpack-entries',
  'zset-max-listpack-value',
] as const;

type Version = [number, number, number];

const LIVE_SINCE: Version = [0, 5, 0];
const LAST_KNOWN: Version = [0, 5, 4];

// Set from extraConfig only by a person: these change how much the database holds or how many
// clients it takes, so BetterDB never offers to change them.
export const OPERATOR_READ_ONLY = new Set(['maxmemory', 'maxmemory-policy', 'maxclients']);

export function parseOperatorVersion(version: string | null | undefined): Version | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec((version ?? '').trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function compare(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

// Whether changing directive's value in extraConfig, or adding it, is applied live.
export function appliesFor(directive: string, operatorVersion: string | null): OperatorApplies {
  const version = parseOperatorVersion(operatorVersion);
  if (!version || compare(version, LAST_KNOWN) > 0) return 'may_restart';
  if (compare(version, LIVE_SINCE) < 0) return 'restart';
  return (LIVE_V050 as readonly string[]).includes(directive.toLowerCase()) ? 'live' : 'restart';
}

// The other names Valkey knows a directive by, from BetterDB's drift table.
export function aliasesOf(directive: string): string[] {
  const row = driftParameterOf(directive);
  if (!row) return [];
  return [row.name, row.alias].filter(
    (name): name is string => !!name && name !== directive.toLowerCase(),
  );
}

export interface HyperspikeValkey {
  metadata: {
    name: string;
    namespace?: string;
    resourceVersion?: string;
    generation?: number;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
  };
  spec?: { extraConfig?: string };
  status?: {
    conditions?: {
      type: string;
      status: string;
      reason?: string;
      message?: string;
      observedGeneration?: number;
    }[];
    configDrift?: {
      pod: string;
      directive: string;
      expected: string;
      live: string;
      declared?: boolean;
    }[];
    nodes?: { name: string; id?: string }[];
    workload?: { operatorVersion?: string };
  };
}

export function valkeyPath(ref: Pick<ConnectionManagedBy, 'namespace' | 'name'>): string {
  return `/apis/${HYPERSPIKE_GROUP}/v1/namespaces/${encodeURIComponent(ref.namespace)}/valkeys/${encodeURIComponent(ref.name)}`;
}

export function conditionsOf(cr: HyperspikeValkey): OperatorCondition[] {
  return (cr.status?.conditions ?? []).map((each) => ({
    type: each.type,
    status: each.status,
    reason: each.reason ?? '',
    message: each.message ?? '',
    observedGeneration: each.observedGeneration ?? null,
  }));
}

// The operator reports drift when its CRD has status.configDrift: the ConfigDrift condition
// is set on every reconcile, while the list is left out when empty.
export function reportsDrift(cr: HyperspikeValkey): boolean {
  return (
    Array.isArray(cr.status?.configDrift) ||
    (cr.status?.conditions ?? []).some((each) => each.type === 'ConfigDrift')
  );
}

// A tool that may put spec.extraConfig back after BetterDB patches it.
export function reconcilerOf(cr: HyperspikeValkey): string | null {
  const keys = [
    ...Object.keys(cr.metadata.labels ?? {}),
    ...Object.keys(cr.metadata.annotations ?? {}),
  ];
  if (keys.some((key) => key.startsWith('argocd.argoproj.io/'))) return 'Argo CD';
  if (
    cr.metadata.labels?.['app.kubernetes.io/instance'] &&
    keys.some((k) => k.includes('argocd'))
  ) {
    return 'Argo CD';
  }
  if (keys.some((key) => /(^|\.)fluxcd\.io\//.test(key))) return 'Flux';
  if (cr.metadata.labels?.['app.kubernetes.io/managed-by'] === 'Helm') return 'Helm';
  // Argo CD's label tracking sets only this label.
  if (cr.metadata.labels?.['app.kubernetes.io/instance']) {
    return 'A deployment tool (the resource has an app.kubernetes.io/instance label, which Argo CD uses)';
  }
  if (cr.metadata.annotations?.['kubectl.kubernetes.io/last-applied-configuration']) {
    return 'kubectl apply';
  }
  return null;
}

export interface ClusterNodeRef {
  id: string;
  address: string;
}

// The BetterDB node a pod runs: the operator's status.nodes gives each pod's cluster node id.
// A pod with no id there, or whose id BetterDB does not see, is left unmapped.
export function mapPod(
  pod: string,
  cr: HyperspikeValkey,
  nodes: readonly ClusterNodeRef[],
): ClusterNodeRef | null {
  const id = cr.status?.nodes?.find((each) => each.name === pod)?.id;
  if (!id) return null;
  return nodes.find((node) => node.id === id) ?? null;
}

export function readOnlyReason(
  entry: { directive: string; declared?: boolean },
  mapped: boolean,
  operatorVersion: string | null,
  extraConfig = '',
): string | null {
  const directive = entry.directive.toLowerCase();
  if (OPERATOR_READ_ONLY.has(directive)) {
    return `BetterDB does not offer to put ${directive} in the Valkey resource or set it back; set it there yourself.${
      directive === 'maxclients'
        ? ' A raise BetterDB made to it shows here until the resource has the new value.'
        : ''
    }`;
  }
  if (!driftParameterOf(directive)) {
    return `BetterDB does not offer fixes for ${directive}.`;
  }
  if (appliesFor(directive, operatorVersion) === 'restart') {
    return `The operator restarts the pods to change ${directive}.`;
  }
  // The operator does not match the two names of one setting: a line under the other name is
  // reported as drift on every pod although the node runs what extraConfig says.
  const alias = aliasesOf(directive).find((name) => extraConfigValue(extraConfig, name) !== null);
  if (alias) {
    return `extraConfig sets this as ${alias}, which the operator does not match to ${directive}, so it reports drift the node does not have.`;
  }
  if (entry.declared) {
    return 'extraConfig sets this directive and the node refused to have it set back. Check the node.';
  }
  if (!mapped) return 'The pod could not be matched to a node BetterDB monitors.';
  return null;
}

export function driftEntriesOf(
  cr: HyperspikeValkey,
  nodes: readonly ClusterNodeRef[],
): Omit<OperatorDriftEntry, 'related'>[] {
  const version = cr.status?.workload?.operatorVersion ?? null;
  return (cr.status?.configDrift ?? []).map((each) => {
    const node = mapPod(each.pod, cr, nodes);
    return {
      pod: each.pod,
      directive: each.directive,
      expected: each.expected,
      live: each.live,
      declared: each.declared === true,
      nodeId: node?.id ?? null,
      address: node?.address ?? null,
      readOnly: readOnlyReason(each, node !== null, version, cr.spec?.extraConfig ?? ''),
    };
  });
}

export function statusOfError(
  err: unknown,
  ref: ConnectionManagedBy,
): { status: Exclude<OperatorDriftStatus, 'ok'>; detail: string } {
  const what = `Valkey ${ref.namespace}/${ref.name}`;
  if (err instanceof KubeNotInClusterError)
    return { status: 'not_in_cluster', detail: err.message };
  if (err instanceof KubeUnreachableError) {
    return { status: 'unreachable', detail: `Could not reach the Kubernetes API: ${err.message}` };
  }
  if (err instanceof KubeApiError) {
    if (err.status === 401) {
      return {
        status: 'forbidden',
        detail: `The Kubernetes API did not accept BetterDB's ServiceAccount token for ${what}. Check that the pod mounts a current token.`,
      };
    }
    if (err.status === 403) {
      return {
        status: 'forbidden',
        detail: `BetterDB's ServiceAccount may not read ${what}. Grant get and patch on it, limited by resourceNames (see the Helm chart's hyperspikeOperator values). A name the Role does not list is refused the same way.`,
      };
    }
    if (err.status === 404) {
      return {
        status: 'not_found',
        detail: `${what} does not exist, or the hyperspike.io CRD is not installed.`,
      };
    }
    return { status: 'error', detail: `The Kubernetes API answered ${err.status} for ${what}.` };
  }
  return { status: 'error', detail: err instanceof Error ? err.message : String(err) };
}
