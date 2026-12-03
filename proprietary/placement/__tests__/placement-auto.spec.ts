import {
  defaultPlacementSettings,
  type PlacementAction,
  type PlacementAutoOptIn,
} from '@betterdb/shared';
import {
  PLACEMENT_BREAKER_COUNT,
  PLACEMENT_BREAKER_WINDOW_MS,
  autoDropReason,
  type AutoDropInput,
} from '../placement-auto';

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
  host: '10.0.0.1',
  port: 6379,
  autoBlockedBy: null,
  recent: [],
  now: NOW,
  ...overrides,
});

describe('autoDropReason', () => {
  it('trips after 2 bad moves in a day', () => {
    expect(PLACEMENT_BREAKER_COUNT).toBe(2);
    expect(PLACEMENT_BREAKER_WINDOW_MS).toBe(86_400_000);
  });

  it('drops on a host change', () => {
    expect(autoDropReason(input({ host: '10.0.0.9' }))).toEqual({
      reason: 'host_changed',
      detail: 'The connection moved from 10.0.0.1:6379 to 10.0.0.9:6379.',
    });
  });

  it('drops on a port change', () => {
    expect(autoDropReason(input({ port: 6380 }))?.reason).toBe('host_changed');
  });

  it('drops when Auto turns unsupported', () => {
    expect(
      autoDropReason(
        input({ autoBlockedBy: { reason: 'tier', detail: 'Auto needs an Enterprise licence.' } }),
      ),
    ).toEqual({
      reason: 'unsupported',
      detail: 'Auto is no longer supported: Auto needs an Enterprise licence.',
    });
  });

  it('keeps Auto while the cluster is only not connected yet', () => {
    expect(
      autoDropReason(
        input({ autoBlockedBy: { reason: 'not_connected', detail: 'Not connected yet.' } }),
      ),
    ).toBeNull();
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
