import type { ActionSupportReason } from '@betterdb/shared';
import {
  effectiveActionMode,
  judgeActionSupport,
  type KindSupportFacts,
  type SharedSupportFacts,
} from '../action-support';

const shared: SharedSupportFacts = {
  connected: true,
  managedProvider: null,
  agent: false,
  memoryStorage: false,
  signIn: true,
};

const kind: KindSupportFacts = {
  anonymousApprove: false,
  flag: { on: true, name: 'FLAG', detail: 'Set FLAG=true.' },
  issues: [],
};

describe('judgeActionSupport', () => {
  it('allows Approve with no issues', () => {
    expect(judgeActionSupport(shared, kind)).toEqual({ issues: [], maxMode: 'approve' });
  });

  it.each<
    [string, Partial<SharedSupportFacts>, Partial<KindSupportFacts>, ActionSupportReason, string]
  >([
    ['not connected', { connected: false }, {}, 'not_connected', 'observe'],
    ['managed', { managedProvider: 'AWS ElastiCache' }, {}, 'provider_managed', 'observe'],
    ['an agent connection', { agent: true }, {}, 'agent_connection', 'recommend'],
    ['memory storage', { memoryStorage: true }, {}, 'memory_storage', 'recommend'],
    [
      'the flag off',
      {},
      { flag: { on: false, name: 'FLAG', detail: 'x' } },
      'flag_off',
      'recommend',
    ],
    ['no sign-in', { signIn: false }, {}, 'no_sign_in', 'recommend'],
    [
      'not a cluster',
      {},
      { issues: [{ reason: 'not_cluster', detail: 'x' }] },
      'not_cluster',
      'observe',
    ],
    [
      'an old server',
      {},
      { issues: [{ reason: 'server_version', detail: 'x' }] },
      'server_version',
      'observe',
    ],
    [
      'a renamed command',
      {},
      { issues: [{ reason: 'command_unavailable', detail: 'x' }] },
      'command_unavailable',
      'observe',
    ],
    ['an ACL refusal', {}, { issues: [{ reason: 'acl', detail: 'x' }] }, 'acl', 'observe'],
  ])('caps the mode with %s', (_name, sharedOverrides, kindOverrides, reason, maxMode) => {
    const support = judgeActionSupport(
      { ...shared, ...sharedOverrides },
      { ...kind, ...kindOverrides },
    );
    expect(support.issues.map((issue) => issue.reason)).toEqual([reason]);
    expect(support.maxMode).toBe(maxMode);
  });

  it('lets a kind that opts in be approved without sign-in', () => {
    expect(
      judgeActionSupport({ ...shared, signIn: false }, { ...kind, anonymousApprove: true }).maxMode,
    ).toBe('approve');
  });

  it('takes the lowest cap across several issues', () => {
    const support = judgeActionSupport(
      { ...shared, memoryStorage: true, signIn: false },
      { ...kind, issues: [{ reason: 'acl', detail: 'x' }] },
    );
    expect(support.issues.map((issue) => issue.reason)).toEqual([
      'memory_storage',
      'no_sign_in',
      'acl',
    ]);
    expect(support.maxMode).toBe('observe');
  });

  it('keeps the chosen mode when it is under the cap, else the cap', () => {
    expect(effectiveActionMode('observe', { issues: [], maxMode: 'recommend' })).toBe('observe');
    expect(effectiveActionMode('approve', { issues: [], maxMode: 'recommend' })).toBe('recommend');
    expect(effectiveActionMode('approve', { issues: [], maxMode: 'approve' })).toBe('approve');
  });
});
