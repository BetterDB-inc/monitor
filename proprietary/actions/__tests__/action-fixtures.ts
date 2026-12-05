import type { Action, ConfigSetPayload } from '@betterdb/shared';

export function migrationCancelAction(overrides: Partial<Action> = {}): Action {
  return {
    id: 'act:1',
    connectionId: 'seed',
    kind: 'migration_cancel',
    state: 'proposed',
    modeAtCreation: 'approve',
    findingKey: 'stuck:n1:job-1',
    title: 'Cancel the stuck slot migration on 10.0.0.1:6379',
    reason: 'Slot migration stuck.',
    nodeIds: ['n1'],
    commands: [{ nodeId: 'n1', address: '10.0.0.1:6379', command: 'CLUSTER CANCELSLOTMIGRATIONS' }],
    payload: {
      sourceNodeId: 'n1',
      sourceAddress: '10.0.0.1:6379',
      jobNames: ['job-1'],
      slotRanges: [[0, 99]],
    },
    gateDecisions: [],
    proposedBy: 'system',
    approvedBy: null,
    rejectedReason: null,
    result: null,
    revertOf: null,
    revertedBy: null,
    createdAt: 1_000,
    approvedAt: null,
    startedAt: null,
    endedAt: null,
    expiresAt: 1_000_000,
    message: null,
    ...overrides,
  };
}

export function configSetPayload(overrides: Partial<ConfigSetPayload> = {}): ConfigSetPayload {
  return {
    source: 'hazard',
    hazardId: 'appendfsync-always-blocking',
    parameter: 'fake-param',
    target: 'yes',
    persist: false,
    nodes: [
      { nodeId: 'n1', address: '10.0.0.1:6379', current: 'no' },
      { nodeId: 'n2', address: '10.0.0.2:6379', current: 'no' },
    ],
    ...overrides,
  };
}

export function configSetAction(overrides: Partial<Action> = {}): Action {
  return migrationCancelAction({
    kind: 'config_set',
    findingKey: 'config:fake-param',
    title: 'Set fake-param to yes on every node',
    nodeIds: ['n1', 'n2'],
    commands: [
      { nodeId: 'n1', address: '10.0.0.1:6379', command: 'CONFIG SET fake-param yes' },
      { nodeId: 'n2', address: '10.0.0.2:6379', command: 'CONFIG SET fake-param yes' },
    ],
    payload: configSetPayload(),
    ...overrides,
  });
}
