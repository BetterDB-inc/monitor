import type {
  Action,
  ActionBlocker,
  ActionKindSupport,
  ActionResult,
  NativeActionKind,
  PlacementStatus,
} from '@betterdb/shared';
import { MemoryAdapter } from '@app/storage/adapters/memory.adapter';
import type { StoragePort } from '@app/common/interfaces/storage-port.interface';
import type { ActivityService } from '@app/activity/activity.service';
import type { LicenseService } from '@proprietary/licenses/license.service';
import type { ActionDraft, ActionKindHandler } from '../action-kind';
import type { ActionSupportReader } from '../action-support';
import { ActionsService, type PlacementModePort } from '../actions.service';
import type { ActionRequest } from '../action-actor';

export type FakeHandler = ActionKindHandler & {
  support: jest.Mock<Promise<ActionKindSupport>, [string]>;
  discover: jest.Mock<Promise<ActionDraft[]>, [string]>;
  validate: jest.Mock<Promise<ActionBlocker[]>, [Action]>;
  execute: jest.Mock;
  inPlace: jest.Mock<Promise<boolean | null>, [Action]>;
  revert: jest.Mock<ActionDraft | null, [Action]>;
};

export function fakeHandler(
  kind: NativeActionKind = 'config_set',
  overrides: Partial<ActionKindHandler> = {},
): FakeHandler {
  const result: ActionResult = { nodes: [], verified: true, warnings: [] };
  return {
    kind,
    label: `Label of ${kind}`,
    description: `Description of ${kind}`,
    anonymousApprove: kind === 'migration_cancel',
    gateChecks: { clusterState: true, allNodesReachable: true },
    modeCeiling: 'approve',
    support: jest.fn().mockResolvedValue({ issues: [], maxMode: 'approve' }),
    discover: jest.fn().mockResolvedValue([]),
    validate: jest.fn().mockResolvedValue([]),
    execute: jest.fn().mockResolvedValue(result),
    inPlace: jest.fn().mockResolvedValue(false),
    revert: jest.fn().mockReturnValue(null),
    ...overrides,
  } as FakeHandler;
}

export function draft(findingKey: string, overrides: Partial<ActionDraft> = {}): ActionDraft {
  return {
    findingKey,
    title: `Fix ${findingKey}`,
    reason: 'Because.',
    nodeIds: ['n1', 'n2'],
    commands: [{ nodeId: 'n1', address: '10.0.0.1:6379', command: 'CONFIG SET p yes' }],
    payload: {
      source: 'hazard',
      hazardId: 'appendfsync-always-blocking',
      parameter: 'p',
      target: 'yes',
      persist: false,
      nodes: [
        { nodeId: 'n1', address: '10.0.0.1:6379', current: 'no' },
        { nodeId: 'n2', address: '10.0.0.2:6379', current: 'no' },
      ],
    },
    ...overrides,
  };
}

export function placementStatus(overrides: Partial<PlacementStatus> = {}): PlacementStatus {
  const available = { available: true, blockedBy: null };
  return {
    connectionId: 'seed',
    connectionName: 'seed',
    mode: 'recommend',
    effectiveMode: 'recommend',
    selectableModes: ['observe', 'recommend', 'approve'],
    support: {
      issues: [],
      modes: {
        observe: available,
        recommend: available,
        approve: available,
        auto: { available: false, blockedBy: 'no_sign_in' },
      },
    },
    balance: null,
    settings: {} as PlacementStatus['settings'],
    policyVersion: 0,
    policyInvalid: null,
    pausedAt: null,
    autoOptIn: null,
    autoDrop: null,
    recommendations: [],
    ...overrides,
  };
}

export const adminRequest = (): ActionRequest & { recorded: jest.Mock } => ({
  actor: { userId: 'u1', email: 'admin@example.com', via: 'session', tokenId: null },
  ip: '10.1.1.1',
  recorded: jest.fn(),
});

export interface Kit {
  storage: StoragePort;
  handlers: FakeHandler[];
  placement: jest.Mocked<PlacementModePort>;
  activity: { record: jest.Mock };
  license: { hasFeature: jest.Mock };
  support: {
    signIn: jest.Mock;
    anonymousApproveAllowed: jest.Mock;
    flag: jest.Mock;
    connectionOf: jest.Mock;
  };
  webhooks: { dispatchActionAutoDropped: jest.Mock };
  cluster: { seedOf: jest.Mock; readPlacementNodeFacts: jest.Mock };
  service: ActionsService;
}

export async function kit(handlers: FakeHandler[] = [fakeHandler()]): Promise<Kit> {
  const storage = new MemoryAdapter() as unknown as StoragePort;
  await storage.initialize();
  const placement = {
    getStatus: jest.fn().mockResolvedValue(placementStatus()),
    setMode: jest.fn().mockResolvedValue(placementStatus()),
  } as jest.Mocked<PlacementModePort>;
  const activity = { record: jest.fn().mockResolvedValue(undefined) };
  const license = { hasFeature: jest.fn().mockReturnValue(true) };
  const support = {
    signIn: jest.fn().mockReturnValue(true),
    anonymousApproveAllowed: jest.fn().mockReturnValue(true),
    // BETTERDB_ACTIONS_AUTO is off unless a test turns it on.
    flag: jest.fn().mockReturnValue(false),
    connectionOf: jest.fn(() => ({ name: 'prod', host: '10.0.0.1', port: 6379 })),
  };
  const webhooks = { dispatchActionAutoDropped: jest.fn().mockResolvedValue(undefined) };
  const cluster = {
    seedOf: jest.fn((id: string) => id),
    readPlacementNodeFacts: jest.fn().mockResolvedValue({
      nodes: ['n1', 'n2', 'n3'].map((id) => ({ id, state: 'healthy' })),
      clusterStateOk: true,
      migrations: 'none',
      persistence: {},
      replication: {},
      pingP50Ms: {},
    }),
  };
  const service = new ActionsService(
    storage,
    handlers,
    placement,
    cluster,
    support as unknown as ActionSupportReader,
    activity as unknown as ActivityService,
    license as unknown as LicenseService,
    webhooks,
  );
  return { storage, handlers, placement, activity, license, support, cluster, webhooks, service };
}
