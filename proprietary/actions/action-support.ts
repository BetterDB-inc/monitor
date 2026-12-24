import { Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  actionModeRank,
  type ConnectionManagedBy,
  type ActionKindSupport,
  type ActionMode,
  type ActionSupportIssue,
  type ActionSupportReason,
} from '@betterdb/shared';
import { ConnectionRegistry } from '@app/connections/connection-registry.service';
import { dialsDataNodes } from '@app/connections/data-node-reach';
import { WORKSPACE_CONFIG, type WorkspaceConfig } from '@app/auth/workspace-config';
import { isCloudMode } from '@app/common/utils/cloud-mode';
import { managedPlacementProvider } from '../placement/placement-support';

const ISSUE_MAX_MODE: Readonly<Record<ActionSupportReason, ActionMode>> = {
  not_connected: 'observe',
  not_cluster: 'observe',
  provider_managed: 'observe',
  server_version: 'observe',
  command_unavailable: 'observe',
  acl: 'observe',
  agent_connection: 'recommend',
  flag_off: 'recommend',
  memory_storage: 'recommend',
  no_sign_in: 'recommend',
  raft: 'observe',
  needs_node_access: 'observe',
  auto_flag_off: 'approve',
  tier: 'approve',
  auto_no_sign_in: 'approve',
  host_changed: 'approve',
  not_operator_managed: 'observe',
};

export function supportIssueMaxMode(reason: ActionSupportReason): ActionMode {
  return ISSUE_MAX_MODE[reason];
}

export interface SharedSupportFacts {
  connected: boolean;
  managedProvider: string | null;
  agent: boolean;
  memoryStorage: boolean;
  signIn: boolean;
  cloud?: boolean;
}

export interface KindSupportFacts {
  anonymousApprove: boolean;
  flag: { on: boolean; name: string; detail: string };
  issues: ActionSupportIssue[];
}

export function sharedSupportIssues(facts: SharedSupportFacts): ActionSupportIssue[] {
  if (!facts.connected) {
    return [
      { reason: 'not_connected', detail: 'The monitor has not connected to this database yet.' },
    ];
  }
  const issues: ActionSupportIssue[] = [];
  if (facts.managedProvider) {
    issues.push({
      reason: 'provider_managed',
      detail: `Managed by ${facts.managedProvider}: BetterDB does not change managed services.`,
    });
  }
  if (facts.agent) {
    issues.push({
      reason: 'agent_connection',
      detail:
        'The monitor reaches this database through a read-only agent, so it cannot send changes.',
    });
  }
  if (facts.memoryStorage) {
    issues.push({
      reason: 'memory_storage',
      detail: 'Running actions needs durable storage (sqlite, turso or postgres).',
    });
  }
  return issues;
}

export function judgeActionSupport(
  shared: SharedSupportFacts,
  kind: KindSupportFacts,
): ActionKindSupport {
  const issues = sharedSupportIssues(shared);
  if (shared.connected) {
    if (!kind.flag.on) issues.push({ reason: 'flag_off', detail: kind.flag.detail });
    if (!shared.signIn && (!kind.anonymousApprove || shared.cloud === true)) {
      issues.push({
        reason: 'no_sign_in',
        detail:
          'This kind needs a signed-in admin to approve it; this install runs without sign-in.',
      });
    }
    issues.push(...kind.issues);
  }
  return { issues, maxMode: maxModeOf(issues) };
}

export function maxModeOf(issues: readonly ActionSupportIssue[]): ActionMode {
  return issues.reduce<ActionMode>((lowest, issue) => {
    const cap = ISSUE_MAX_MODE[issue.reason];
    return actionModeRank(cap) < actionModeRank(lowest) ? cap : lowest;
  }, 'approve');
}

export function effectiveActionMode(mode: ActionMode, support: ActionKindSupport): ActionMode {
  return actionModeRank(mode) <= actionModeRank(support.maxMode) ? mode : support.maxMode;
}

export function flagOn(config: Pick<ConfigService, 'get'>, name: string): boolean {
  return String(config.get(name)) === 'true';
}

@Injectable()
export class ActionSupportReader {
  constructor(
    private readonly registry: ConnectionRegistry,
    private readonly config: ConfigService,
    @Optional() @Inject(WORKSPACE_CONFIG) private readonly workspace?: WorkspaceConfig,
  ) {}

  shared(
    connectionId: string,
    servers: ReadonlyArray<Record<string, string | undefined> | undefined> = [],
  ): SharedSupportFacts {
    const config = this.registry.getConfig(connectionId);
    let connected = false;
    try {
      connected = config !== null && this.registry.get(connectionId).isConnected();
    } catch {
      connected = false;
    }
    const managedProvider =
      managedPlacementProvider(config?.host, undefined) ??
      servers.map((server) => managedPlacementProvider(undefined, server)).find(Boolean) ??
      null;
    return {
      connected,
      managedProvider,
      agent: !dialsDataNodes(config),
      memoryStorage: String(this.config.get('STORAGE_TYPE') ?? 'memory') === 'memory',
      signIn: this.signIn(),
      cloud: this.cloud(),
    };
  }

  signIn(): boolean {
    return this.workspace?.enabled === true;
  }

  anonymousApproveAllowed(): boolean {
    return !this.cloud();
  }

  private cloud(): boolean {
    return this.workspace?.mode === 'cloud' || isCloudMode();
  }

  clusterEnabled(connectionId: string): boolean | null {
    try {
      return this.registry.get(connectionId).getCapabilities().clusterEnabled === true;
    } catch {
      return null;
    }
  }

  flag(name: string): boolean {
    return flagOn(this.config, name);
  }

  // What the connection points at, from what it reported when it connected.
  serverMode(connectionId: string): 'cluster' | 'standalone' | 'sentinel' | 'proxy' | null {
    try {
      const capabilities = this.registry.get(connectionId).getCapabilities();
      if (capabilities.isSentinel === true) return 'sentinel';
      if (capabilities.isProxy === true) return 'proxy';
      return capabilities.clusterEnabled === true ? 'cluster' : 'standalone';
    } catch {
      return null;
    }
  }

  // The name an admin types to turn on Auto, and where the connection points.
  connectionOf(connectionId: string): { name: string; host: string; port: number } {
    const config = this.registry.getConfig(connectionId);
    return {
      name: config?.name || connectionId,
      host: config?.host ?? '',
      port: config?.port ?? 0,
    };
  }

  managedBy(connectionId: string): ConnectionManagedBy | null {
    return this.registry.getConfig(connectionId)?.managedBy ?? null;
  }
}
