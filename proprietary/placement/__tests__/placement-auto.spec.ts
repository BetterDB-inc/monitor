import {
  defaultPlacementSettings,
  type PlacementAction,
  type PlacementAutoOptIn,
} from '@betterdb/shared';
import {
  PLACEMENT_BREAKER_COUNT,
  PLACEMENT_BREAKER_WINDOW_MS,
  autoDropReason,
  autoSupportHere,
  type AutoDropInput,
} from '../placement-auto';
import type { PlacementSupport } from '@betterdb/shared';

const HOUR = 60 * 60_000;
const NOW = 1_800_000_000_000;

const optIn: PlacementAutoOptIn = {
  userId: 'u1',
  email: 'u1@x',
  at: NOW - 48 * HOUR,
  policyVersion: 3,
  host: '10.0.0.1',
  port: 6379,
};

const action = (overrides: Partial<PlacementAction> = {}): PlacementAction => ({
  id: 'a1',
  connectionId: 'seed',
  clusterNodes: ['src', 't1'],
  kind: 'spread',
  state: 'succeeded',
  modeAtCreation: 'auto',
  plan: null as unknown as PlacementAction['plan'],
  settingsSnapshot: defaultPlacementSettings(),
  policyVersion: 3,
  gateDecisions: [],
  approvedBy: null,
  proposedBy: null,
  loadBefore: null,
  loadProjected: null,
  loadMeasured: null,
  verdict: null,
  sourceShardId: 'src',
  rollbackOf: null,
  rolledBackBy: null,
  createdAt: NOW - 3 * HOUR,
  approvedAt: NOW - 3 * HOUR,
  startedAt: NOW - 3 * HOUR,
  endedAt: NOW - HOUR,
  verifiedAt: NOW - HOUR,
  anomalyEventIds: [],
  message: null,
  ...overrides,
});

const worse = (overrides: Partial<PlacementAction> = {}) =>
  action({ state: 'rolled_back', verdict: { verdict: 'worse' }, ...overrides });

const input = (overrides: Partial<AutoDropInput> = {}): AutoDropInput => ({
  optIn,
  issues: [],
  recent: [],
  now: NOW,
  ...overrides,
});

describe('autoDropReason', () => {
  it('trips after 2 bad moves in a day', () => {
    expect(PLACEMENT_BREAKER_COUNT).toBe(2);
    expect(PLACEMENT_BREAKER_WINDOW_MS).toBe(86_400_000);
  });

  it.each([
    ['tier', 'Auto needs an Enterprise licence.'],
    ['acl', 'NOPERM.'],
    ['provider_managed', 'Managed.'],
    ['auto_flag_off', 'Auto is off on this install (BETTERDB_PLACEMENT_AUTO).'],
    ['flag_off', 'Running slot moves is off on this install (BETTERDB_SLOT_MIGRATION).'],
    ['no_sign_in', 'Auto needs a signed-in admin; this install runs without sign-in.'],
  ] as const)('keeps the shared opt-in on what only this monitor lacks: %s', (reason, detail) => {
    expect(autoDropReason(input({ issues: [{ reason, detail }] }))).toBeNull();
  });

  it.each([
    ['not_connected', { reason: 'not_connected', detail: 'Not connected yet.' }],
    ['slot_stats_off', { reason: 'slot_stats_off', detail: 'Per-slot load is not collected.' }],
    [
      'an unread server version',
      { reason: 'server_version', detail: 'Could not be read.', unread: true },
    ],
    [
      'an unchecked MIGRATESLOTS',
      { reason: 'command_unavailable', detail: 'Could not be checked.', unread: true },
    ],
    [
      'unread modules',
      { reason: 'module_unsupported', detail: 'Modules could not be read.', unread: true },
    ],
  ] as const)('keeps Auto on a transient blocker: %s', (_name, issue) => {
    expect(autoDropReason(input({ issues: [issue] }))).toBeNull();
  });

  it.each([
    ['server_version', 'A primary runs Valkey 8.1.'],
    ['command_unavailable', 'CLUSTER MIGRATESLOTS is renamed.'],
    ['module_unsupported', 'A primary loads ldap.'],
    ['memory_storage', 'Memory.'],
    ['not_cluster', 'Not a cluster.'],
    ['per_node_connections', 'Per node.'],
    ['not_dialed', 'Through an agent.'],
    ['copy_only', 'Copy only.'],
  ] as const)('drops on a lasting blocker: %s', (reason, detail) => {
    expect(autoDropReason(input({ issues: [{ reason, detail }] }))).toEqual({
      reason: 'unsupported',
      detail: `Auto is no longer supported: ${detail}`,
    });
  });

  it('drops on a lasting blocker listed after a transient one', () => {
    expect(
      autoDropReason(
        input({
          issues: [
            { reason: 'slot_stats_off', detail: 'Per-slot load is not collected.' },
            { reason: 'memory_storage', detail: 'Memory.' },
          ],
        }),
      )?.detail,
    ).toBe('Auto is no longer supported: Memory.');
  });

  it('drops after 2 rolled-back or ineffective actions in 24 h', () => {
    expect(
      autoDropReason(input({ recent: [worse({ id: 'a1' }), action({ id: 'a2', state: 'ineffective' })] })),
    ).toEqual({
      reason: 'circuit_breaker',
      detail: '2 slot moves in the last 24 hours made things worse or did not help.',
    });
  });

  it('counts a worse verdict that was kept, whatever the rollback ended as', () => {
    expect(
      autoDropReason(
        input({
          recent: [
            worse({ id: 'a1', state: 'succeeded' }),
            worse({ id: 'a2', state: 'rollback_failed' }),
          ],
        }),
      )?.reason,
    ).toBe('circuit_breaker');
  });

  it('does not count inconclusive', () => {
    expect(
      autoDropReason(
        input({
          recent: [
            worse({ id: 'a1' }),
            action({ id: 'a2', state: 'inconclusive', verdict: { verdict: 'inconclusive' } }),
          ],
        }),
      ),
    ).toBeNull();
  });

  it('does not count a guard abort', () => {
    expect(
      autoDropReason(input({ recent: [worse({ id: 'a1' }), action({ id: 'a2', state: 'aborted' })] })),
    ).toBeNull();
  });

  it('does not count actions older than 24 h', () => {
    expect(
      autoDropReason(
        input({ recent: [worse({ id: 'a1' }), worse({ id: 'a2', verifiedAt: NOW - 25 * HOUR })] }),
      ),
    ).toBeNull();
  });

  it('does not count actions started before the opt-in', () => {
    expect(
      autoDropReason(
        input({ recent: [worse({ id: 'a1' }), worse({ id: 'a2', createdAt: optIn.at - 1 })] }),
      ),
    ).toBeNull();
  });

  it('does not count rollbacks themselves', () => {
    expect(
      autoDropReason(
        input({ recent: [worse({ id: 'a1' }), worse({ id: 'a2', kind: 'rollback' })] }),
      ),
    ).toBeNull();
  });

  it('keeps Auto otherwise', () => {
    expect(autoDropReason(input({ recent: [worse(), action({ id: 'a2' })] }))).toBeNull();
  });
});

describe('autoSupportHere', () => {
  const open = (mode: boolean) => ({ available: mode, blockedBy: null });
  const support: PlacementSupport = {
    issues: [],
    modes: { observe: open(true), recommend: open(true), approve: open(true), auto: open(true) },
  };

  it('keeps Auto on the address the opt-in was given for', () => {
    expect(autoSupportHere(support, optIn, '10.0.0.1', 6379)).toBe(support);
  });

  it.each([
    ['another host', '10.0.0.9', 6379],
    ['another port', '10.0.0.1', 6380],
  ])('holds Auto on this monitor when it reaches the cluster at %s', (_name, host, port) => {
    expect(autoSupportHere(support, optIn, host, port)).toEqual({
      issues: [
        {
          reason: 'host_changed',
          detail: `Auto was turned on for 10.0.0.1:6379, and this monitor connects to ${host}:${port}.`,
        },
      ],
      modes: { ...support.modes, auto: { available: false, blockedBy: 'host_changed' } },
    });
  });

  it('leaves the support alone without an opt-in', () => {
    expect(autoSupportHere(support, null, '10.0.0.9', 6379)).toBe(support);
  });
});
