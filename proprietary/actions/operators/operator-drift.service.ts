import {
  ACTION_ID_PREFIX,
  type ConfigSetPayload,
  type ConfigTunePayload,
  type ConnectionManagedBy,
  type OperatorDriftEntry,
  type OperatorDriftRelated,
  type OperatorDriftStatus,
  type OperatorDriftView,
} from '@betterdb/shared';
import type { ConfigSetClusterPort, ConfigSetStorage } from '../kinds/config-set.kind';
import { driftParameterOf } from '../kinds/config-drift';
import type { KubePort } from './kube-client';
import {
  conditionsOf,
  driftEntriesOf,
  reconcilerOf,
  reportsDrift,
  statusOfError,
  valkeyPath,
  type ClusterNodeRef,
  type HyperspikeValkey,
} from './hyperspike';

export const OPERATOR_VIEW_CACHE_MS = 10_000;
export const OPERATOR_DRIFT = 'OPERATOR_DRIFT';

export interface ManagedBySource {
  managedBy(connectionId: string): ConnectionManagedBy | null;
}

export interface OperatorDriftDeps {
  kube: KubePort;
  managed: ManagedBySource;
  cluster: Pick<ConfigSetClusterPort, 'readSlotMoves'>;
  storage: Pick<ConfigSetStorage, 'listActions'>;
  now?: () => number;
}

export type CrRead =
  | { status: 'ok'; ref: ConnectionManagedBy; cr: HyperspikeValkey }
  | {
      status: Exclude<OperatorDriftStatus, 'ok'>;
      ref: ConnectionManagedBy | null;
      detail: string;
    };

// Reads the drift the operator reports on a connection's custom resource. GET only: the Role
// BetterDB is given has no list or watch.
export class OperatorDriftService {
  private readonly now: () => number;
  private readonly views = new Map<
    string,
    { at: number; ref: string; view: Promise<OperatorDriftView> }
  >();

  constructor(private readonly deps: OperatorDriftDeps) {
    this.now = deps.now ?? Date.now;
  }

  managedBy(connectionId: string): ConnectionManagedBy | null {
    return this.deps.managed.managedBy(connectionId);
  }

  // Always a fresh read, for checks before and during a change.
  async readCr(connectionId: string): Promise<CrRead> {
    const ref = this.deps.managed.managedBy(connectionId);
    if (!ref) {
      return {
        status: 'not_managed',
        ref: null,
        detail: 'This connection is not marked as run by a Kubernetes operator.',
      };
    }
    let cr: HyperspikeValkey;
    try {
      cr = await this.deps.kube.get<HyperspikeValkey>(valkeyPath(ref));
    } catch (err) {
      return { ref, ...statusOfError(err, ref) };
    }
    if (!reportsDrift(cr)) {
      const version = cr.status?.workload?.operatorVersion;
      return {
        status: 'no_drift_reporting',
        ref,
        detail: `The operator${version ? ` (${version})` : ''} does not report config drift on this resource; that needs valkey-operator v0.5.3 or later. Drift is unknown, not absent.`,
      };
    }
    return { status: 'ok', ref, cr };
  }

  async nodesOf(connectionId: string): Promise<ClusterNodeRef[]> {
    const { nodes } = await this.deps.cluster.readSlotMoves(connectionId);
    return nodes.map((node) => ({ id: node.id, address: node.address }));
  }

  view(connectionId: string): Promise<OperatorDriftView> {
    const now = this.now();
    // A view of another resource, or of none, is not served once the setting changed.
    const ref = JSON.stringify(this.managedBy(connectionId));
    const cached = this.views.get(connectionId);
    if (cached && cached.ref === ref && now - cached.at < OPERATOR_VIEW_CACHE_MS) {
      return cached.view;
    }
    const view = this.readView(connectionId, now);
    this.views.set(connectionId, { at: now, ref, view });
    view.catch(() => this.views.delete(connectionId));
    return view;
  }

  forget(connectionId: string): void {
    this.views.delete(connectionId);
  }

  private async readView(connectionId: string, now: number): Promise<OperatorDriftView> {
    const read = await this.readCr(connectionId);
    const empty = {
      managedBy: read.ref,
      operatorVersion: null,
      generation: null,
      conditions: [],
      entries: [],
      reconciledBy: null,
      readAt: now,
    };
    if (read.status !== 'ok') return { ...empty, status: read.status, detail: read.detail };
    const { cr } = read;
    let nodes: ClusterNodeRef[] = [];
    let unmappedWhy: string | null = null;
    try {
      nodes = await this.nodesOf(connectionId);
    } catch (err) {
      unmappedWhy = `Could not list the cluster nodes, so no pod is matched to a node: ${err instanceof Error ? err.message : String(err)}`;
    }
    const related = await this.relatedProposals(connectionId).catch(
      () => [] as (OperatorDriftRelated & { key: string })[],
    );
    const entries: OperatorDriftEntry[] = driftEntriesOf(cr, nodes).map((entry) => {
      const key = driftParameterOf(entry.directive)?.name ?? entry.directive.toLowerCase();
      return {
        ...entry,
        readOnly: unmappedWhy && entry.nodeId === null ? unmappedWhy : entry.readOnly,
        related: related
          .filter((each) => key !== undefined && each.key === key)
          .map(({ key: _key, ...each }) => each),
      };
    });
    const count = entries.length;
    return {
      ...empty,
      status: 'ok',
      detail:
        count === 0
          ? 'The operator reports no drift. It checks only the directives it applies live, so other settings may still differ.'
          : `The operator reports ${count} drifted value${count === 1 ? '' : 's'}.`,
      operatorVersion: cr.status?.workload?.operatorVersion ?? null,
      generation: cr.metadata.generation ?? null,
      conditions: conditionsOf(cr).filter((each) => /^Config/.test(each.type)),
      entries,
      reconciledBy: reconcilerOf(cr),
    };
  }

  // BetterDB's own open drift proposals: linked from the operator's entries, not repeated.
  private async relatedProposals(
    connectionId: string,
  ): Promise<(OperatorDriftRelated & { key: string })[]> {
    // Open proposals and the raises config_tune made are read apart, so neither crowds out
    // the other.
    const [open, tuned] = await Promise.all([
      this.deps.storage.listActions(connectionId, {
        kinds: ['config_set', 'config_tune'],
        states: ['proposed', 'approved', 'running'],
        limit: 50,
      }),
      // A raise config_tune made shows as drift only once it ran.
      this.deps.storage.listActions(connectionId, {
        kinds: ['config_tune'],
        states: ['succeeded'],
        createdFrom: this.now() - 7 * 24 * 60 * 60_000,
        limit: 50,
      }),
    ]);
    const items = [
      ...open.items,
      ...tuned.items.filter(
        (action) =>
          action.kind === 'config_tune' && action.state === 'succeeded' && !action.revertedBy,
      ),
    ];
    return items.flatMap((action) => {
      const key =
        action.kind === 'config_tune'
          ? (action.payload as ConfigTunePayload).parameter.toLowerCase()
          : (action.payload as ConfigSetPayload).source === 'drift'
            ? driftParameterOf((action.payload as ConfigSetPayload).parameter)?.name
            : null;
      if (!key || !action.id.startsWith(ACTION_ID_PREFIX)) return [];
      return [
        {
          key,
          actionId: action.id,
          title: action.title,
          link: `/actions?id=${encodeURIComponent(action.id)}`,
        },
      ];
    });
  }
}
