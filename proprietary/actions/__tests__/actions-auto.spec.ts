import type { Action, ActionNodeResult } from '@betterdb/shared';
import type { ActivityService } from '@app/activity/activity.service';
import { ActionProposerService } from '../action-proposer.service';
import { ActionRunnerService } from '../action-runner.service';
import { autoPaceHold, nativeAutoDrop } from '../actions-auto';
import { newAction } from '../actions.service';
import { adminRequest, draft, fakeHandler, kit, type Kit } from './action-test-kit';

const HOUR = 60 * 60_000;

function autoAction(overrides: Partial<Action> = {}): Action {
  return {
    ...newAction('seed', 'config_set', draft('config:p'), 'auto', 1_000),
    startedBy: 'auto',
    state: 'failed',
    approvedAt: 1_500,
    endedAt: 2_000,
    ...overrides,
  };
}

const node = (status: ActionNodeResult['status']): ActionNodeResult => ({
  nodeId: 'n1',
  address: '10.0.0.1:6379',
  status,
  message: null,
  before: 'no',
  after: null,
  at: 1_500,
});

describe('nativeAutoDrop', () => {
  const now = 3_000;

  it.each<[string, Partial<Action>[], boolean]>([
    ['two failures', [{}, {}], true],
    ['a failure and a block', [{}, { state: 'blocked' }], true],
    [
      'a failure and a node that may have been changed',
      [
        {},
        {
          state: 'succeeded',
          result: { nodes: [node('maybe_sent')], verified: false, warnings: [] },
        },
      ],
      true,
    ],
    ['one failure', [{}], false],
    ['a failure and a success', [{}, { state: 'succeeded' }], false],
    ['failures an admin approved', [{ startedBy: 'approval' }, { startedBy: 'approval' }], false],
    ['failures approved before the opt-in', [{ approvedAt: 500 }, { approvedAt: 500 }], false],
    [
      'proposed before the opt-in, approved after it',
      [{ createdAt: 500 }, { createdAt: 500 }],
      true,
    ],
    [
      'a run a restart stopped before it sent anything',
      [{}, { message: 'Interrupted by a restart; no command is recorded as sent.' }],
      false,
    ],
    ['failures more than a day ago', [{ endedAt: now - 25 * HOUR }, {}], false],
    ['failed reverts', [{ revertOf: 'act:x' }, { revertOf: 'act:y' }], false],
  ])('%s: drops %s', (_name, actions, drops) => {
    const recent = actions.map((each, index) => autoAction({ id: `act:${index}`, ...each }));
    const drop = nativeAutoDrop({ optInAt: 1_000, issues: [], recent, now });
    expect(drop?.reason ?? null).toBe(drops ? 'circuit_breaker' : null);
  });

  it('lets a kind judge its own ended actions, and falls back to the shared rule on null', () => {
    const recent = [autoAction({ id: 'act:0' }), autoAction({ id: 'act:1' })];
    const spared = nativeAutoDrop({
      optInAt: 1_000,
      issues: [],
      recent,
      now,
      countsAgainst: () => false,
    });
    expect(spared).toBeNull();
    const shared = nativeAutoDrop({
      optInAt: 1_000,
      issues: [],
      recent,
      now,
      countsAgainst: () => null,
    });
    expect(shared?.reason).toBe('circuit_breaker');
  });

  it('drops on an issue that will not pass, and keeps Auto through one that may', () => {
    const recent: Action[] = [];
    expect(
      nativeAutoDrop({
        optInAt: 0,
        issues: [{ reason: 'agent_connection', detail: 'Read-only agent.' }],
        recent,
        now,
      }),
    ).toEqual({ reason: 'unsupported', detail: 'Auto is no longer supported: Read-only agent.' });
    expect(
      nativeAutoDrop({
        optInAt: 0,
        issues: [
          { reason: 'not_connected', detail: 'Down.' },
          { reason: 'auto_flag_off', detail: 'Off.' },
          { reason: 'acl', detail: 'NOPERM.' },
          // Both are also reported before the first read of the cluster after a start.
          { reason: 'raft', detail: 'CLUSTER INFO not read yet.' },
          { reason: 'not_cluster', detail: 'Probe failed.' },
        ],
        recent,
        now,
      }),
    ).toBeNull();
  });
});

describe('autoPaceHold', () => {
  const now = 10 * HOUR;

  it('holds while an Auto-started action is open', () => {
    expect(autoPaceHold([autoAction({ state: 'running' })], now)).toBe(
      'Another action Auto started on this cluster has not ended yet.',
    );
    expect(
      autoPaceHold([autoAction({ state: 'approved', startedBy: 'approval' })], now),
    ).toBeNull();
  });

  it('holds the seventh start in an hour', () => {
    const started = (at: number) => autoAction({ state: 'succeeded', approvedAt: at });
    const six = Array.from({ length: 6 }, (_, index) => started(now - index * 60_000));
    expect(autoPaceHold(six, now)).toBe(
      'Auto already started 6 actions on this cluster in the last hour.',
    );
    expect(autoPaceHold([...six.slice(1), started(now - 2 * HOUR)], now)).toBeNull();
  });
});

async function autoKit(): Promise<Kit> {
  const k = await kit([fakeHandler('config_set', { modeCeiling: 'auto' })]);
  k.support.flag.mockReturnValue(true);
  return k;
}

// A pass a moment after the opt-in: a proposal made in the same millisecond does not count.
const later = () => Date.now() + 1_000;

const turnOn = (k: Kit) =>
  k.service.setMode('seed', 'config_set', 'auto', adminRequest(), 'prod', '10.0.0.1:6379');

describe('choosing Auto', () => {
  it('is not offered, and nothing new is shown, while the install flag is off', async () => {
    const k = await kit([fakeHandler('config_set', { modeCeiling: 'auto' })]);
    const [, status] = await k.service.kinds('seed');
    expect(status.selectableModes).toEqual(['observe', 'recommend', 'approve']);
    expect(status.support.issues).toEqual([]);
    expect(status.modeCeiling).toBe('auto');
    expect(await turnOn(k)).toEqual({
      status: 'mode_unavailable',
      blockedBy: 'auto_flag_off',
      detail: 'Auto for actions is off on this install (BETTERDB_ACTIONS_AUTO).',
    });
  });

  it('needs the licence feature', async () => {
    const k = await autoKit();
    k.license.hasFeature.mockImplementation((feature: string) => feature !== 'actionsAuto');
    expect(await turnOn(k)).toMatchObject({ status: 'mode_unavailable', blockedBy: 'tier' });
  });

  it('needs a kind that supports Approve', async () => {
    const k = await autoKit();
    k.handlers[0].support.mockResolvedValue({
      issues: [{ reason: 'no_sign_in', detail: 'Sign in.' }],
      maxMode: 'recommend',
    });
    expect(await turnOn(k)).toMatchObject({ status: 'mode_unavailable', blockedBy: 'no_sign_in' });
  });

  it('needs a person signed in to the web app, not a token or the CLI', async () => {
    const k = await autoKit();
    const token = { ...adminRequest(), actor: { ...adminRequest().actor, via: 'token' as const } };
    expect(
      await k.service.setMode('seed', 'config_set', 'auto', token, 'prod', '10.0.0.1:6379'),
    ).toMatchObject({
      status: 'mode_unavailable',
      blockedBy: 'no_sign_in',
    });
    k.support.signIn.mockReturnValue(false);
    expect(await turnOn(k)).toMatchObject({
      status: 'mode_unavailable',
      blockedBy: 'auto_no_sign_in',
    });
  });

  it('keeps an approval possible for a kind stored in Auto once sign-in is off', async () => {
    const k = await kit([
      fakeHandler('migration_cancel', { modeCeiling: 'auto', anonymousApprove: true }),
    ]);
    k.support.flag.mockReturnValue(true);
    await k.service.setMode(
      'seed',
      'migration_cancel',
      'auto',
      adminRequest(),
      'prod',
      '10.0.0.1:6379',
    );
    k.support.signIn.mockReturnValue(false);
    const [, status] = await k.service.kinds('seed');
    expect(status).toMatchObject({ mode: 'auto', effectiveMode: 'approve' });
    expect(status.support.issues.map((issue) => issue.reason)).toEqual(['auto_no_sign_in']);
    expect(status.support.maxMode).toBe('approve');
  });

  it('needs the connection name typed', async () => {
    const k = await autoKit();
    expect(
      await k.service.setMode(
        'seed',
        'config_set',
        'auto',
        adminRequest(),
        'staging',
        '10.0.0.1:6379',
      ),
    ).toEqual({
      status: 'bad_mode',
      message: 'Type the name of this connection in confirmName to turn on Auto.',
    });
    expect(await k.storage.getActionModes('seed')).toEqual([]);
  });

  it('needs the address the admin was shown, and refuses one the connection left', async () => {
    const k = await autoKit();
    expect(await k.service.setMode('seed', 'config_set', 'auto', adminRequest(), 'prod')).toEqual({
      status: 'bad_mode',
      message:
        'Send the address this connection points at (10.0.0.1:6379) in confirmAddress to turn on Auto.',
    });
    // The connection was pointed elsewhere while the dialog was open.
    k.support.connectionOf.mockReturnValue({ name: 'prod', host: '10.0.0.9', port: 6379 });
    expect(await turnOn(k)).toEqual({
      status: 'bad_mode',
      message:
        'This connection now points at 10.0.0.9:6379, not 10.0.0.1:6379. Turn on Auto again to confirm the new address.',
    });
    expect(await k.storage.getActionModes('seed')).toEqual([]);
  });

  it('shows the address Auto would be tied to', async () => {
    const k = await autoKit();
    const [, status] = await k.service.kinds('seed');
    expect(status).toMatchObject({ connectionName: 'prod', connectionAddress: '10.0.0.1:6379' });
  });

  it('stores who opted in, and lowering the mode clears it', async () => {
    const k = await autoKit();
    expect(await turnOn(k)).toMatchObject({
      mode: 'auto',
      effectiveMode: 'auto',
      selectableModes: ['observe', 'recommend', 'approve', 'auto'],
      autoOptIn: {
        userId: 'u1',
        email: 'admin@example.com',
        at: expect.any(Number),
        host: '10.0.0.1',
        port: 6379,
      },
      autoDrop: null,
    });
    expect(await k.service.setMode('seed', 'config_set', 'approve', adminRequest())).toMatchObject({
      mode: 'approve',
      autoOptIn: null,
    });
  });

  it('runs a stored Auto as Approve, saying why, once the flag is off', async () => {
    const k = await autoKit();
    await turnOn(k);
    k.support.flag.mockReturnValue(false);
    const [, status] = await k.service.kinds('seed');
    expect(status).toMatchObject({ mode: 'auto', effectiveMode: 'approve' });
    expect(status.support.issues.map((issue) => issue.reason)).toEqual(['auto_flag_off']);
  });

  it('runs a stored Auto as Approve once the connection points at another address', async () => {
    const k = await autoKit();
    await turnOn(k);
    k.support.connectionOf.mockReturnValue({ name: 'prod', host: '10.0.0.9', port: 6379 });
    const [, status] = await k.service.kinds('seed');
    expect(status).toMatchObject({ mode: 'auto', effectiveMode: 'approve' });
    expect(status.support.issues).toEqual([
      {
        reason: 'host_changed',
        detail:
          'Auto was turned on for 10.0.0.1:6379, and this connection now points at 10.0.0.9:6379.',
      },
    ]);
    // An admin may still approve.
    expect(status.support.maxMode).toBe('approve');
  });

  it('ties Auto to the new address when an admin turns it on again', async () => {
    const k = await autoKit();
    await turnOn(k);
    k.support.connectionOf.mockReturnValue({ name: 'prod', host: '10.0.0.9', port: 6379 });
    expect(
      await k.service.setMode(
        'seed',
        'config_set',
        'auto',
        adminRequest(),
        'prod',
        '10.0.0.9:6379',
      ),
    ).toMatchObject({
      mode: 'auto',
      effectiveMode: 'auto',
      autoOptIn: { host: '10.0.0.9', port: 6379 },
      support: { issues: [] },
    });
  });

  it('runs a stored Auto without an opt-in as Approve', async () => {
    const k = await autoKit();
    await k.storage.saveActionMode('seed', 'config_set', 'auto', 1);
    const [, status] = await k.service.kinds('seed');
    expect(status).toMatchObject({ mode: 'auto', effectiveMode: 'approve' });
  });
});

describe('Auto in the proposer', () => {
  const proposer = (k: Kit) =>
    new ActionProposerService(k.storage, k.service, {
      list: () => [{ id: 'seed', isConnected: true }],
    });
  const stored = async (k: Kit) => (await k.storage.listActions('seed', {})).items;

  it('approves a new proposal itself when the gate allows it', async () => {
    const k = await autoKit();
    await turnOn(k);
    k.handlers[0].discover.mockResolvedValue([draft('config:p')]);
    await proposer(k).tick(later());
    const [action] = await stored(k);
    expect(action).toMatchObject({
      state: 'approved',
      startedBy: 'auto',
      modeAtCreation: 'auto',
      approvedBy: { source: 'system', userId: 'system:actions' },
    });
    expect(k.activity.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'action.approve',
        actor: expect.objectContaining({ userId: 'system:actions' }),
        details: expect.objectContaining({ startedBy: 'auto' }),
      }),
    );
  });

  it('leaves a proposal the gate holds for an admin, saying Auto held it', async () => {
    const k = await autoKit();
    await turnOn(k);
    k.handlers[0].discover.mockResolvedValue([draft('config:p')]);
    k.cluster.readPlacementNodeFacts.mockResolvedValue({
      nodes: ['n1', 'n2'].map((id) => ({ id, state: 'healthy' })),
      clusterStateOk: false,
      migrations: 'none',
      persistence: {},
      replication: {},
      pingP50Ms: {},
    });
    const run = proposer(k);
    await run.tick(later());
    await run.tick(later());
    const [action] = await stored(k);
    expect(action.state).toBe('proposed');
    expect(action.gateDecisions).toHaveLength(1);
    expect(action.gateDecisions[0].blockers[0].detail).toBe(
      'Auto held this: CLUSTER INFO does not report cluster_state:ok.',
    );
  });

  it('starts one at a time on a cluster', async () => {
    const k = await autoKit();
    await turnOn(k);
    k.handlers[0].discover.mockResolvedValue([
      draft('config:p'),
      draft('config:q', { nodeIds: ['n3'] }),
    ]);
    await proposer(k).tick(later());
    const states = (await stored(k)).map((each) => each.state).sort();
    expect(states).toEqual(['approved', 'proposed']);
  });

  it('sees an Auto-started run that was proposed more than a week ago', async () => {
    const k = await autoKit();
    const now = Date.now();
    const old = newAction('seed', 'config_set', draft('config:old'), 'auto', now - 8 * 24 * HOUR);
    await k.storage.createActionIfNoneOpen(old);
    await k.storage.transitionAction(old.id, ['proposed'], {
      state: 'approved',
      approvedAt: now - 8 * 24 * HOUR,
      startedBy: 'auto',
    });
    await k.storage.transitionAction(old.id, ['approved'], { state: 'running' });
    expect(await k.service.autoPace('seed', now)).toBe(
      'Another action Auto started on this cluster has not ended yet.',
    );
  });

  it("shows Auto's pace hold on the kind while it is in Auto", async () => {
    const k = await autoKit();
    expect((await k.service.kinds('seed'))[1].autoPaceHold).toBeNull();
    await turnOn(k);
    expect((await k.service.kinds('seed'))[1].autoPaceHold).toBeNull();
    const now = Date.now();
    const run = newAction('seed', 'config_set', draft('config:run'), 'auto', now);
    await k.storage.createActionIfNoneOpen(run);
    await k.storage.transitionAction(run.id, ['proposed'], {
      state: 'approved',
      approvedAt: now,
      startedBy: 'auto',
    });
    expect((await k.service.kinds('seed'))[1].autoPaceHold).toBe(
      'Another action Auto started on this cluster has not ended yet.',
    );
  });

  it('also starts a proposal that was open before the opt-in', async () => {
    const k = await autoKit();
    k.handlers[0].discover.mockResolvedValue([draft('config:p')]);
    await k.service.setMode('seed', 'config_set', 'approve', adminRequest());
    await proposer(k).tick(Date.now() - 60_000);
    await turnOn(k);
    await proposer(k).tick(later());
    expect((await stored(k)).map((each) => each.state)).toEqual(['approved']);
  });

  it('does not approve when the mode was lowered while the gate was read', async () => {
    const k = await autoKit();
    await turnOn(k);
    k.handlers[0].discover.mockResolvedValue([draft('config:p')]);
    k.handlers[0].validate.mockImplementation(async () => {
      await k.storage.saveActionMode('seed', 'config_set', 'approve', Date.now());
      return [];
    });
    await proposer(k).tick(later());
    expect((await stored(k)).map((each) => each.state)).toEqual(['proposed']);
  });

  it('starts nothing in a pass whose breaker check failed', async () => {
    const k = await autoKit();
    await turnOn(k);
    k.handlers[0].discover.mockResolvedValue([draft('config:p')]);
    const check = jest
      .spyOn(k.service, 'checkAuto')
      .mockRejectedValueOnce(new Error('storage down'));
    await proposer(k).tick(later());
    expect((await stored(k)).map((each) => each.state)).toEqual(['proposed']);
    check.mockRestore();
    await proposer(k).tick(later());
    expect((await stored(k)).map((each) => each.state)).toEqual(['approved']);
  });

  it('goes past a proposal the gate holds to the next one', async () => {
    const k = await autoKit();
    await turnOn(k);
    k.handlers[0].discover.mockResolvedValue([
      draft('config:p'),
      draft('config:q', { nodeIds: ['n3'] }),
    ]);
    k.handlers[0].validate.mockImplementation(async (action) =>
      action.findingKey === 'config:p' ? [{ kind: 'unknown', detail: 'Not yet.' }] : [],
    );
    await proposer(k).tick(later());
    const byKey = Object.fromEntries(
      (await stored(k)).map((each) => [each.findingKey, each.state]),
    );
    expect(byKey).toEqual({ 'config:p': 'proposed', 'config:q': 'approved' });
  });

  it('approved by an admin, an action is not counted as started by Auto', async () => {
    const k = await autoKit();
    k.handlers[0].discover.mockResolvedValue([draft('config:p')]);
    await k.service.setMode('seed', 'config_set', 'approve', adminRequest());
    await proposer(k).tick(later());
    const [action] = await stored(k);
    const result = await k.service.approve('seed', action.id, {}, adminRequest());
    expect(result).toMatchObject({ status: 'approved', action: { startedBy: 'approval' } });
  });
});

describe('an action Auto approved', () => {
  it('does not run once an admin lowered the mode', async () => {
    const k = await autoKit();
    await turnOn(k);
    k.handlers[0].discover.mockResolvedValue([draft('config:p')]);
    await new ActionProposerService(k.storage, k.service, {
      list: () => [{ id: 'seed', isConnected: true }],
    }).tick(later());
    expect((await k.storage.listActions('seed', {})).items[0].state).toBe('approved');
    await k.service.setMode('seed', 'config_set', 'approve', adminRequest());
    await new ActionRunnerService(
      k.storage,
      k.service,
      k.activity as unknown as ActivityService,
    ).tick(Date.now());
    const [action] = (await k.storage.listActions('seed', {})).items;
    expect(action).toMatchObject({
      state: 'expired',
      message: 'Auto was turned off for this kind before it started.',
    });
    expect(k.handlers[0].execute).not.toHaveBeenCalled();
  });
});

describe('an action Auto approved, after the connection was pointed elsewhere', () => {
  it('does not run, and the proposer starts nothing', async () => {
    const k = await autoKit();
    await turnOn(k);
    k.handlers[0].discover.mockResolvedValue([draft('config:p')]);
    const proposer = new ActionProposerService(k.storage, k.service, {
      list: () => [{ id: 'seed', isConnected: true }],
    });
    await proposer.tick(later());
    expect((await k.storage.listActions('seed', {})).items[0].state).toBe('approved');
    k.support.connectionOf.mockReturnValue({ name: 'prod', host: '10.0.0.9', port: 6379 });
    await new ActionRunnerService(
      k.storage,
      k.service,
      k.activity as unknown as ActivityService,
    ).tick(Date.now());
    expect((await k.storage.listActions('seed', {})).items[0].state).toBe('expired');
    expect(k.handlers[0].execute).not.toHaveBeenCalled();
    k.handlers[0].discover.mockResolvedValue([draft('config:q', { nodeIds: ['n3'] })]);
    await proposer.tick(later());
    const states = (await k.storage.listActions('seed', {})).items.map((each) => each.state);
    expect(states.sort()).toEqual(['expired', 'proposed']);
    // The monitor pointed elsewhere leaves the grant as it is.
    expect((await k.storage.getActionModes('seed'))[0]).toMatchObject({
      mode: 'auto',
      autoDrop: null,
    });
  });
});

describe('an action Auto approved, whose grant ends while the gate is read', () => {
  it('does not start', async () => {
    const k = await autoKit();
    await turnOn(k);
    k.handlers[0].discover.mockResolvedValue([draft('config:p')]);
    await new ActionProposerService(k.storage, k.service, {
      list: () => [{ id: 'seed', isConnected: true }],
    }).tick(later());
    k.handlers[0].validate.mockImplementation(async () => {
      await k.storage.saveActionMode('seed', 'config_set', 'approve', Date.now());
      return [];
    });
    await new ActionRunnerService(
      k.storage,
      k.service,
      k.activity as unknown as ActivityService,
    ).tick(Date.now());
    const [action] = (await k.storage.listActions('seed', {})).items;
    expect(action.state).toBe('expired');
    expect(k.handlers[0].execute).not.toHaveBeenCalled();
  });
});

describe('an action Auto approved, while the cluster is briefly not readable', () => {
  it('waits behind the gate instead of expiring', async () => {
    const k = await autoKit();
    await turnOn(k);
    k.handlers[0].discover.mockResolvedValue([draft('config:p')]);
    await new ActionProposerService(k.storage, k.service, {
      list: () => [{ id: 'seed', isConnected: true }],
    }).tick(later());
    k.handlers[0].support.mockResolvedValue({
      issues: [{ reason: 'not_connected', detail: 'Down.' }],
      maxMode: 'observe',
    });
    await new ActionRunnerService(
      k.storage,
      k.service,
      k.activity as unknown as ActivityService,
    ).tick(Date.now());
    const [action] = (await k.storage.listActions('seed', {})).items;
    expect(action.state).toBe('approved');
    expect(k.handlers[0].execute).not.toHaveBeenCalled();
  });
});

describe('the Auto breaker', () => {
  it('counts an action proposed before the opt-in and failed after Auto approved it', async () => {
    const k = await autoKit();
    k.handlers[0].execute.mockResolvedValue({
      nodes: [node('failed')],
      verified: false,
      warnings: [],
    });
    const proposer = new ActionProposerService(k.storage, k.service, {
      list: () => [{ id: 'seed', isConnected: true }],
    });
    const run = new ActionRunnerService(
      k.storage,
      k.service,
      k.activity as unknown as ActivityService,
    );
    await k.service.setMode('seed', 'config_set', 'approve', adminRequest());
    k.handlers[0].discover.mockResolvedValue([draft('config:p')]);
    await proposer.tick(Date.now() - 60_000);
    await turnOn(k);
    await proposer.tick(later());
    await run.tick(Date.now());
    k.handlers[0].discover.mockResolvedValue([draft('config:q')]);
    await proposer.tick(later());
    await run.tick(Date.now());
    const [, status] = await k.service.kinds('seed');
    expect(status.autoDrop?.reason).toBe('circuit_breaker');
  });

  it('drops the kind to Approve after two Auto-started actions fail, and says so', async () => {
    const k = await autoKit();
    await turnOn(k);
    k.handlers[0].execute.mockResolvedValue({
      nodes: [node('failed')],
      verified: false,
      warnings: [],
    });
    const run = new ActionRunnerService(
      k.storage,
      k.service,
      k.activity as unknown as ActivityService,
    );
    const proposer = new ActionProposerService(k.storage, k.service, {
      list: () => [{ id: 'seed', isConnected: true }],
    });
    for (const key of ['config:p', 'config:q']) {
      k.handlers[0].discover.mockResolvedValue([draft(key)]);
      await proposer.tick(later());
      await run.tick(later());
    }
    const [, status] = await k.service.kinds('seed');
    expect(status).toMatchObject({
      mode: 'approve',
      effectiveMode: 'approve',
      autoOptIn: null,
      autoDrop: { reason: 'circuit_breaker', at: expect.any(Number) },
    });
    expect(k.activity.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'action.mode',
        targetId: 'config_set',
        actor: expect.objectContaining({ userId: 'system:actions' }),
        details: expect.objectContaining({
          from: 'auto',
          to: 'approve',
          reason: 'circuit_breaker',
        }),
      }),
    );
    expect(k.webhooks.dispatchActionAutoDropped).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: 'seed',
        kind: 'config_set',
        reason: 'circuit_breaker',
        message: expect.stringMatching(/^Auto for Label of config_set was set back to Approve: 2 /),
        instance: { host: '10.0.0.1', port: 6379 },
      }),
    );
    // A new proposal waits for an admin.
    k.handlers[0].discover.mockResolvedValue([draft('config:r')]);
    await proposer.tick(later());
    const open = (await k.storage.listActions('seed', { states: ['proposed', 'approved'] })).items;
    expect(open.map((each) => each.state)).toEqual(['proposed']);
  });
});
