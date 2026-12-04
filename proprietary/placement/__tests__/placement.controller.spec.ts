import { activityRecorded } from '@app/activity/activity-actions';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { Actor } from '@betterdb/shared';
import { MutationGuard, READ_ONLY_MESSAGE } from '@app/auth/guards/mutation.guard';
import { WORKSPACE_CONFIG, type WorkspaceConfig } from '@app/auth/workspace-config';
import { PlacementController, McpPlacementController } from '../placement.controller';
import { DEFAULT_PLACEMENT_SETTINGS } from '@betterdb/shared';
import {
  PlacementModeError,
  PlacementPolicyConflictError,
  PlacementPolicyError,
  PlacementService,
} from '../placement.service';
import { ANONYMOUS_PLACEMENT_ACTOR } from '../placement-actor';

jest.mock('@proprietary/licenses', () => ({
  LicenseGuard: class {
    canActivate() {
      return true;
    }
  },
  RequiresFeature: () => () => undefined,
  Feature: { ANOMALY_DETECTION: 'anomaly-detection', PLACEMENT_AUTO: 'placementAuto' },
}));

const status = { connectionId: 'seed', mode: 'recommend' };

function placement() {
  return {
    getStatus: jest.fn().mockResolvedValue(status),
    setMode: jest.fn().mockResolvedValue(status),
    setSettings: jest.fn().mockResolvedValue(status),
    licenseTier: jest.fn().mockReturnValue('pro'),
  };
}

describe('PlacementController', () => {
  it('returns the placement status of the connection', async () => {
    const service = placement();
    const controller = new PlacementController(service as unknown as PlacementService);
    await expect(controller.getStatus('c1')).resolves.toBe(status);
    expect(service.getStatus).toHaveBeenCalledWith('c1');
  });

  it('sets a known mode', async () => {
    const service = placement();
    const controller = new PlacementController(service as unknown as PlacementService);
    await expect(controller.setMode('c1', { mode: 'recommend' })).resolves.toBe(status);
    expect(service.setMode).toHaveBeenCalledWith('c1', 'recommend', undefined, undefined);
  });

  it('passes the signed-in admin and the typed name to setMode', async () => {
    const service = placement();
    const controller = new PlacementController(service as unknown as PlacementService, {
      enabled: true,
    } as never);
    const admin = {
      userId: 'u1',
      email: 'u1@x',
      role: 'admin' as const,
      isOwner: false,
      via: 'session' as const,
      tokenId: null,
    };

    await controller.setMode('c1', { mode: 'auto', confirmName: 'prod' }, {
      actor: admin,
      ip: '10.1.1.1',
    });

    expect(service.setMode).toHaveBeenCalledWith(
      'c1',
      'auto',
      { userId: 'u1', email: 'u1@x', via: 'session', tokenId: null },
      'prod',
    );
  });

  it('answers 402 with the entitlement error when Auto needs Enterprise', async () => {
    const service = placement();
    service.setMode.mockRejectedValue(
      new PlacementModeError('Auto needs an Enterprise licence.', 'tier'),
    );
    const controller = new PlacementController(service as unknown as PlacementService);
    await expect(controller.setMode('c1', { mode: 'auto', confirmName: 'c1' })).rejects.toMatchObject({
      status: 402,
      response: {
        statusCode: 402,
        message: 'This feature requires an Enterprise license',
        feature: 'placementAuto',
        currentTier: 'pro',
        requiredTier: 'Enterprise',
        upgradeUrl: 'https://betterdb.com/pricing',
      },
    });
  });

  it('shows who opted into Auto without the email to a member', async () => {
    const service = placement();
    const optIn = { userId: 'u1', email: 'u1@x', at: 1, policyVersion: 2, host: 'h', port: 1 };
    service.getStatus.mockResolvedValue({ ...status, autoOptIn: optIn });
    const controller = new PlacementController(service as unknown as PlacementService);
    const member = { actor: { role: 'member' } } as never;
    const admin = { actor: { role: 'admin' } } as never;

    await expect(controller.getStatus('c1', member)).resolves.toMatchObject({
      autoOptIn: { ...optIn, email: null },
    });
    await expect(controller.getStatus('c1', admin)).resolves.toMatchObject({ autoOptIn: optIn });
  });

  it.each([[{}], [{ mode: 'turbo' }], [null], ['recommend']])('rejects the body %j', async (body) => {
    const controller = new PlacementController(placement() as unknown as PlacementService);
    await expect(controller.setMode('c1', body)).rejects.toThrow(BadRequestException);
  });

  it('answers 400 with the reason when the mode is refused', async () => {
    const service = placement();
    service.setMode.mockRejectedValue(new PlacementModeError('Slot placement needs cluster mode.', 'not_cluster'));
    const controller = new PlacementController(service as unknown as PlacementService);
    await expect(controller.setMode('c1', { mode: 'recommend' })).rejects.toMatchObject({
      response: { message: 'Slot placement needs cluster mode.', blockedBy: 'not_cluster' },
    });
  });

  it('answers 409 when the policy changed while Auto was being turned on', async () => {
    const service = placement();
    service.setMode.mockRejectedValue(new PlacementPolicyConflictError());
    const controller = new PlacementController(service as unknown as PlacementService);
    await expect(
      controller.setMode('c1', { mode: 'auto', confirmName: 'c1' }),
    ).rejects.toMatchObject({
      status: 409,
      response: { reason: 'version_conflict' },
    });
  });
});

describe('PlacementController policy', () => {
  it('saves the policy at the version it read', async () => {
    const service = placement();
    const controller = new PlacementController(service as unknown as PlacementService);
    await expect(
      controller.setPolicy('c1', { policy: DEFAULT_PLACEMENT_SETTINGS, version: 3 }),
    ).resolves.toBe(status);
    expect(service.setSettings).toHaveBeenCalledWith('c1', DEFAULT_PLACEMENT_SETTINGS, 3);
  });

  it.each([
    [{}],
    [{ policy: {} }],
    [{ policy: {}, version: -1 }],
    [{ policy: {}, version: 1.5 }],
    [{ policy: {}, version: 2_147_483_648 }],
    [null],
  ])('rejects the body %j', async (body) => {
    const controller = new PlacementController(placement() as unknown as PlacementService);
    await expect(controller.setPolicy('c1', body)).rejects.toThrow(BadRequestException);
  });

  it('answers 400 with the validation errors', async () => {
    const service = placement();
    service.setSettings.mockRejectedValue(
      new PlacementPolicyError(['resolveRatio: must be below triggerRatio']),
    );
    const controller = new PlacementController(service as unknown as PlacementService);
    await expect(controller.setPolicy('c1', { policy: {}, version: 0 })).rejects.toMatchObject({
      status: 400,
      response: { errors: ['resolveRatio: must be below triggerRatio'] },
    });
  });

  it('answers 409 when the policy changed since it was read', async () => {
    const service = placement();
    service.setSettings.mockRejectedValue(new PlacementPolicyConflictError());
    const controller = new PlacementController(service as unknown as PlacementService);
    await expect(controller.setPolicy('c1', { policy: {}, version: 0 })).rejects.toMatchObject({
      status: 409,
      response: { reason: 'version_conflict' },
    });
  });
});

describe('McpPlacementController', () => {
  it('returns the placement status for an instance', async () => {
    const service = placement();
    const registry = { get: jest.fn() };
    const controller = new McpPlacementController(service as unknown as PlacementService, registry as never);
    await expect(controller.getStatus('c1')).resolves.toBe(status);
    expect(registry.get).toHaveBeenCalledWith('c1');
  });
});

describe('PlacementController roles', () => {
  const workspace = { enabled: true } as WorkspaceConfig;
  const actor = (role: Actor['role']): Actor => ({
    userId: role,
    email: `${role}@x`,
    role,
    isOwner: false,
    via: 'session',
    tokenId: null,
  });
  let app: NestFastifyApplication;
  let service: ReturnType<typeof placement>;
  let signedIn: Actor;

  beforeEach(async () => {
    service = placement();
    const mod = await Test.createTestingModule({
      controllers: [PlacementController],
      providers: [
        { provide: PlacementService, useValue: service },
        { provide: WORKSPACE_CONFIG, useValue: workspace },
        { provide: APP_GUARD, useClass: MutationGuard },
      ],
    }).compile();
    app = mod.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app
      .getHttpAdapter()
      .getInstance()
      .addHook('onRequest', async (req: unknown) => {
        (req as { actor?: Actor }).actor = signedIn;
      });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  afterEach(async () => app.close());

  const putMode = () =>
    app.inject({
      method: 'PUT',
      url: '/anomaly/placement/mode',
      headers: { 'x-connection-id': 'c1' },
      payload: { mode: 'observe' },
    });

  it('refuses a member changing the mode', async () => {
    signedIn = actor('member');
    const res = await putMode();
    expect(res.statusCode).toBe(403);
    expect(res.json().message).toBe(READ_ONLY_MESSAGE);
    expect(service.setMode).not.toHaveBeenCalled();
  });

  it('refuses a member changing the policy and lets an admin', async () => {
    const putPolicy = () =>
      app.inject({
        method: 'PUT',
        url: '/anomaly/placement/policy',
        headers: { 'x-connection-id': 'c1' },
        payload: { policy: DEFAULT_PLACEMENT_SETTINGS, version: 0 },
      });
    signedIn = actor('member');
    expect((await putPolicy()).statusCode).toBe(403);
    expect(service.setSettings).not.toHaveBeenCalled();
    signedIn = actor('admin');
    expect((await putPolicy()).statusCode).toBe(200);
    expect(service.setSettings).toHaveBeenCalledWith('c1', DEFAULT_PLACEMENT_SETTINGS, 0);
  });

  it('lets a member read the status and an admin change the mode', async () => {
    signedIn = actor('member');
    const read = await app.inject({ method: 'GET', url: '/anomaly/placement', headers: { 'x-connection-id': 'c1' } });
    expect(read.statusCode).toBe(200);
    signedIn = actor('admin');
    expect((await putMode()).statusCode).toBe(200);
    expect(service.setMode).toHaveBeenCalledWith(
      'c1',
      'observe',
      { userId: 'admin', email: 'admin@x', via: 'session', tokenId: null },
      undefined,
    );
  });

  it('refuses a member approving, pausing or rolling back and lets an admin', async () => {
    const approveAction = jest.fn().mockResolvedValue({ status: 'started', run: { id: 'p1' } });
    const pauseAction = jest.fn().mockResolvedValue(status);
    Object.assign(service, { approveAction, pause: pauseAction });
    const approve = () =>
      app.inject({
        method: 'POST',
        url: '/anomaly/placement/actions/p1/approve',
        headers: { 'x-connection-id': 'c1' },
        payload: { moves: [{ targetShardId: 'b', ranges: [[0, 10]] }] },
      });
    const pause = () =>
      app.inject({
        method: 'POST',
        url: '/anomaly/placement/pause',
        headers: { 'x-connection-id': 'c1' },
      });
    const rollbackAction = jest.fn().mockResolvedValue({ status: 'started', run: { id: 'r1' } });
    Object.assign(service, { rollbackAction });
    const rollback = () =>
      app.inject({
        method: 'POST',
        url: '/anomaly/placement/actions/p1/rollback',
        headers: { 'x-connection-id': 'c1' },
      });
    signedIn = actor('member');
    expect((await approve()).statusCode).toBe(403);
    expect((await pause()).statusCode).toBe(403);
    expect((await rollback()).statusCode).toBe(403);
    expect(approveAction).not.toHaveBeenCalled();
    expect(pauseAction).not.toHaveBeenCalled();
    expect(rollbackAction).not.toHaveBeenCalled();
    signedIn = actor('admin');
    expect((await approve()).statusCode).toBe(200);
    expect((await pause()).statusCode).toBe(200);
    expect((await rollback()).statusCode).toBe(200);
  });
});

describe('PlacementController actions', () => {
  const moves = [{ targetShardId: 'b', ranges: [[0, 10]] }];
  const admin: Actor = {
    userId: 'u1',
    email: 'ops@example.com',
    role: 'admin',
    isOwner: false,
    via: 'session',
    tokenId: null,
  };
  const proposal = {
    id: 'p1',
    connectionId: 'seed',
    state: 'approved',
    approvedBy: {
      source: 'ui',
      userId: 'u1',
      email: 'ops@example.com',
      via: 'session',
      tokenId: null,
    },
  };

  function actions() {
    return {
      ...placement(),
      listActions: jest.fn().mockResolvedValue({ items: [proposal], nextCursor: null }),
      getAction: jest.fn().mockResolvedValue({ action: proposal, steps: [] }),
      approveAction: jest.fn().mockResolvedValue({ status: 'started', run: { id: 'p1' } }),
      rejectAction: jest.fn().mockResolvedValue({ status: 'rejected', action: proposal }),
      cancelAction: jest.fn().mockResolvedValue({ status: 'cancelling', run: { id: 'p1' } }),
      rollbackAction: jest.fn().mockResolvedValue({ status: 'started', run: { id: 'r1' } }),
      previewRollback: jest.fn().mockResolvedValue({ status: 'ready', plan: { moves: [] } }),
      pause: jest.fn().mockResolvedValue(status),
      resume: jest.fn().mockResolvedValue(status),
      recordFailure: jest.fn(),
    };
  }

  const controllerOf = (service: ReturnType<typeof actions>, enabled = true) =>
    new PlacementController(service as unknown as PlacementService, { enabled } as WorkspaceConfig);
  const req = (actor: Actor | null = admin) => ({ actor, ip: '10.1.1.1' }) as never;

  it('approves with the moves shown, as the signed-in admin from the UI', async () => {
    const service = actions();
    await expect(controllerOf(service).approve('c1', 'p1', { moves }, req())).resolves.toEqual({
      id: 'p1',
    });
    expect(service.approveAction).toHaveBeenCalledWith('c1', 'p1', moves, {
      actor: { userId: 'u1', email: 'ops@example.com', via: 'session', tokenId: null },
      ip: '10.1.1.1',
      source: 'ui',
      recorded: expect.any(Function),
    });
  });

  it('marks the request recorded once the service writes its row', async () => {
    const service = actions();
    const request = { actor: admin, ip: '10.1.1.1' };
    await controllerOf(service).approve('c1', 'p1', { moves }, request as never);
    expect(activityRecorded(request)).toBe(false);
    service.approveAction.mock.calls[0][3].recorded();
    expect(activityRecorded(request)).toBe(true);
  });

  it('approves as anonymous with the address it came from when sign-in is off', async () => {
    const service = actions();
    await controllerOf(service, false).approve('c1', 'p1', { moves }, req(null));
    expect(service.approveAction).toHaveBeenCalledWith('c1', 'p1', moves, {
      actor: ANONYMOUS_PLACEMENT_ACTOR,
      ip: '10.1.1.1',
      source: 'ui',
      recorded: expect.any(Function),
    });
  });

  it.each([
    [{ status: 'changed', reason: 'plan_changed' }, 409, { reason: 'plan_changed' }],
    [
      { status: 'changed', reason: 'source_unhealthy' },
      409,
      {
        reason: 'source_unhealthy',
        message: 'The hot shard is not a healthy primary now, so this proposal ended.',
      },
    ],
    [
      { status: 'changed', reason: 'no_plan' },
      409,
      { reason: 'no_plan', message: 'The hot shard has no plan any more, so this proposal ended.' },
    ],
    [
      { status: 'not_proposed', state: 'expired' },
      409,
      { reason: 'not_proposed', state: 'expired' },
    ],
    [{ status: 'not_found' }, 404, {}],
    [
      { status: 'blocked', blockedBy: 'gate', blockers: [{ kind: 'paused' }] },
      403,
      { blockedBy: 'gate', blockers: [{ kind: 'paused' }] },
    ],
    [{ status: 'refused', message: 'ERR busy' }, 502, { message: 'ERR busy' }],
  ])('answers an approval that ended %j with %i', async (result, code, response) => {
    const service = actions();
    service.approveAction.mockResolvedValue(result);
    await expect(controllerOf(service).approve('c1', 'p1', { moves }, req())).rejects.toMatchObject(
      {
        status: code,
        response: expect.objectContaining(response),
      },
    );
  });

  it.each([[{}], [{ moves: 'all' }], [null]])('refuses to approve the body %j', async (body) => {
    const service = actions();
    await expect(controllerOf(service).approve('c1', 'p1', body, req())).rejects.toThrow(
      BadRequestException,
    );
    expect(service.approveAction).not.toHaveBeenCalled();
  });

  it('rejects a proposal and answers 409 once it is no longer proposed', async () => {
    const service = actions();
    await expect(controllerOf(service).reject('c1', 'p1', req())).resolves.toBe(proposal);
    service.rejectAction.mockResolvedValue({ status: 'not_proposed', state: 'approved' });
    await expect(controllerOf(service).reject('c1', 'p1', req())).rejects.toMatchObject({
      status: 409,
    });
  });

  it('cancels a running action and answers 409 when nothing runs', async () => {
    const service = actions();
    await expect(controllerOf(service).cancel('c1', 'p1', req())).resolves.toEqual({ id: 'p1' });
    service.cancelAction.mockResolvedValue({ status: 'not_running' });
    await expect(controllerOf(service).cancel('c1', 'p1', req())).rejects.toMatchObject({
      status: 409,
      response: { reason: 'not_running' },
    });
  });

  it('rolls back a finished action as the signed-in admin from the UI', async () => {
    const service = actions();
    await expect(controllerOf(service).rollback('c1', 'p1', req())).resolves.toEqual({
      id: 'r1',
    });
    expect(service.rollbackAction).toHaveBeenCalledWith('c1', 'p1', {
      actor: { userId: 'u1', email: 'ops@example.com', via: 'session', tokenId: null },
      ip: '10.1.1.1',
      source: 'ui',
      recorded: expect.any(Function),
    });
  });

  it.each([
    [{ status: 'cannot_roll_back', reason: 'ranges_moved' }, 409, { reason: 'ranges_moved' }],
    [{ status: 'cannot_roll_back', reason: 'too_old' }, 409, { reason: 'too_old' }],
    [{ status: 'cannot_roll_back', reason: 'state' }, 409, { reason: 'state' }],
    [{ status: 'not_found' }, 404, {}],
    [
      { status: 'blocked', blockedBy: 'gate', blockers: [{ kind: 'failover' }] },
      403,
      { blockedBy: 'gate', blockers: [{ kind: 'failover' }] },
    ],
    [{ status: 'refused', message: 'ERR busy' }, 502, { message: 'ERR busy' }],
  ])('answers a rollback that ended %j with %i', async (result, code, response) => {
    const service = actions();
    service.rollbackAction.mockResolvedValue(result);
    await expect(controllerOf(service).rollback('c1', 'p1', req())).rejects.toMatchObject({
      status: code,
      response: expect.objectContaining(response),
    });
  });

  it('previews what a rollback would move back', async () => {
    const service = actions();
    await expect(controllerOf(service).previewRollback('c1', 'p1')).resolves.toEqual({
      plan: { moves: [] },
    });
    expect(service.previewRollback).toHaveBeenCalledWith('c1', 'p1');
  });

  it.each([
    [{ status: 'cannot_roll_back', reason: 'too_old' }, 409, { reason: 'too_old' }],
    [{ status: 'not_found' }, 404, {}],
  ])('answers a rollback preview that ended %j with %i', async (result, code, response) => {
    const service = actions();
    service.previewRollback.mockResolvedValue(result);
    await expect(controllerOf(service).previewRollback('c1', 'p1')).rejects.toMatchObject({
      status: code,
      response: expect.objectContaining(response),
    });
  });

  it('pauses and resumes slot moves for the signed-in admin', async () => {
    const service = actions();
    await controllerOf(service).pause('c1', req());
    await controllerOf(service).resume('c1', req());
    const request = expect.objectContaining({ ip: '10.1.1.1', source: 'ui' });
    expect(service.pause).toHaveBeenCalledWith('c1', request);
    expect(service.resume).toHaveBeenCalledWith('c1', request);
  });

  it('shows the opt-in email only to an admin on the policy, pause and resume answers', async () => {
    const optIn = { userId: 'u1', email: 'u1@x', at: 1, policyVersion: 2, host: 'h', port: 1 };
    const service = actions();
    const saved = { ...status, autoOptIn: optIn, exclusionsExpanded: false, exclusionsExpandProblem: null };
    service.setSettings.mockResolvedValue(saved);
    service.pause.mockResolvedValue({ ...status, autoOptIn: optIn });
    service.resume.mockResolvedValue({ ...status, autoOptIn: optIn });
    const controller = controllerOf(service);
    const member = req({ ...admin, role: 'member' });
    const body = { policy: DEFAULT_PLACEMENT_SETTINGS, version: 3 };

    await expect(controller.setPolicy('c1', body, member)).resolves.toEqual({
      ...saved,
      autoOptIn: { ...optIn, email: null },
    });
    await expect(controller.pause('c1', member)).resolves.toMatchObject({
      autoOptIn: { ...optIn, email: null },
    });
    await expect(controller.resume('c1', member)).resolves.toMatchObject({
      autoOptIn: { ...optIn, email: null },
    });
    await expect(controller.setPolicy('c1', body, req())).resolves.toMatchObject({
      autoOptIn: optIn,
    });
    await expect(controller.pause('c1', req())).resolves.toMatchObject({ autoOptIn: optIn });
  });

  it('lists the actions by the query it was given', async () => {
    const service = actions();
    await controllerOf(service).listActions(
      'c1',
      { state: 'proposed,approved', from: '10', to: '20', cursor: 'abc', limit: '5' },
      req(),
    );
    expect(service.listActions).toHaveBeenCalledWith('c1', {
      states: ['proposed', 'approved'],
      from: 10,
      to: 20,
      cursor: 'abc',
      limit: 5,
    });
  });

  it.each([
    [{ state: 'done' }],
    [{ from: 'yesterday' }],
    [{ limit: '0' }],
    [{ to: '-1' }],
    [{ state: ['proposed', 'running'] }],
    [{ cursor: ['c1', 'c2'] }],
  ])(
    'refuses the list query %j',
    async (query) => {
      const service = actions();
      await expect(controllerOf(service).listActions('c1', query, req())).rejects.toThrow(
        BadRequestException,
      );
    },
  );

  it('hides who approved from members', async () => {
    const service = actions();
    const member = { ...admin, role: 'member' as const };
    const page = await controllerOf(service).listActions('c1', {}, req(member));
    expect(page.items[0].approvedBy).toMatchObject({ userId: 'u1', email: null });
    const read = await controllerOf(service).getAction('c1', 'p1', req(member));
    expect(read.action.approvedBy).toMatchObject({ email: null });
    const own = await controllerOf(service).getAction('c1', 'p1', req());
    expect(own.action.approvedBy).toMatchObject({ email: 'ops@example.com' });
  });

  it('records an approval with a bad moves body when sign-in is off', async () => {
    const service = actions();
    const request = { actor: null, ip: '10.1.1.1' };
    await expect(
      controllerOf(service, false).approve('c1', 'p1', { moves: 'x' }, request as never),
    ).rejects.toMatchObject({ status: 400 });
    expect(service.recordFailure).toHaveBeenCalledWith(
      expect.objectContaining({ actor: ANONYMOUS_PLACEMENT_ACTOR, ip: '10.1.1.1', source: 'ui' }),
      {
        action: 'placement.action.approve',
        statusCode: 400,
        connectionId: 'c1',
        targetType: 'placement_action',
        targetId: 'p1',
      },
    );
  });

  it('records an action it does not hold and a request that threw', async () => {
    const service = actions();
    service.approveAction.mockResolvedValue({ status: 'not_found' });
    service.rejectAction.mockRejectedValue(new Error('storage down'));
    await expect(
      controllerOf(service, false).approve('c1', 'p9', { moves }, req(null)),
    ).rejects.toMatchObject({ status: 404 });
    await expect(controllerOf(service, false).reject('c1', 'p1', req(null))).rejects.toThrow(
      'storage down',
    );
    expect(service.recordFailure.mock.calls.map(([, input]) => input)).toEqual([
      {
        action: 'placement.action.approve',
        statusCode: 404,
        connectionId: 'c1',
        targetType: 'placement_action',
        targetId: 'p9',
      },
      {
        action: 'placement.action.reject',
        statusCode: 500,
        connectionId: 'c1',
        targetType: 'placement_action',
        targetId: 'p1',
      },
    ]);
  });

  it('records a pause that failed against the connection', async () => {
    const service = actions();
    service.pause.mockRejectedValue(new Error('storage down'));
    await expect(controllerOf(service, false).pause('c1', req(null))).rejects.toThrow();
    expect(service.recordFailure.mock.calls[0][1]).toEqual({
      action: 'placement.paused',
      statusCode: 500,
      connectionId: 'c1',
      targetType: 'connection',
      targetId: 'c1',
    });
  });

  it('records no second row for a refusal the service already recorded', async () => {
    const service = actions();
    service.approveAction.mockImplementation(async (_c, _a, _m, request) => {
      request.recorded();
      return { status: 'changed', reason: 'plan_changed' };
    });
    await expect(
      controllerOf(service, false).approve('c1', 'p1', { moves }, req(null)),
    ).rejects.toMatchObject({ status: 409 });
    expect(service.recordFailure).not.toHaveBeenCalled();
  });

  it('answers 404 for an action it does not hold', async () => {
    const service = actions();
    service.getAction.mockResolvedValue(null);
    await expect(controllerOf(service).getAction('c1', 'p9', req())).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe('McpPlacementController actions', () => {
  const tokenUser: Actor = {
    userId: 'u2',
    email: 'agent@example.com',
    role: 'admin',
    isOwner: false,
    via: 'token',
    tokenId: 't1',
  };

  it('approves for the token user with the MCP source', async () => {
    const service = {
      approveAction: jest.fn().mockResolvedValue({ status: 'started', run: { id: 'p1' } }),
    };
    const registry = { get: jest.fn() };
    const controller = new McpPlacementController(
      service as unknown as PlacementService,
      registry as never,
      { enabled: true } as WorkspaceConfig,
    );
    const moves = [{ targetShardId: 'b', ranges: [[0, 10]] }];
    await expect(
      controller.approve('c1', 'p1', { moves }, { actor: tokenUser, ip: '10.2.2.2' } as never),
    ).resolves.toEqual({ id: 'p1' });
    expect(registry.get).toHaveBeenCalledWith('c1');
    expect(service.approveAction).toHaveBeenCalledWith('c1', 'p1', moves, {
      actor: { userId: 'u2', email: 'agent@example.com', via: 'token', tokenId: 't1' },
      ip: '10.2.2.2',
      source: 'mcp',
      recorded: expect.any(Function),
    });
  });

  it('records a failed agent request when sign-in is off', async () => {
    const service = {
      cancelAction: jest.fn(),
      recordFailure: jest.fn(),
    };
    const registry = {
      get: jest.fn(() => {
        throw new NotFoundException('Connection c9 not found');
      }),
    };
    const controller = new McpPlacementController(
      service as unknown as PlacementService,
      registry as never,
      { enabled: false } as WorkspaceConfig,
    );
    await expect(
      controller.cancel('c9', 'p1', { actor: null, ip: '10.2.2.2' } as never),
    ).rejects.toMatchObject({ status: 404 });
    expect(service.recordFailure).toHaveBeenCalledWith(
      expect.objectContaining({ ip: '10.2.2.2', source: 'mcp' }),
      {
        action: 'placement.action.cancel',
        statusCode: 404,
        connectionId: 'c9',
        targetType: 'placement_action',
        targetId: 'p1',
      },
    );
  });

  it('rolls back for the token user with the MCP source', async () => {
    const service = {
      rollbackAction: jest.fn().mockResolvedValue({ status: 'started', run: { id: 'r1' } }),
    };
    const registry = { get: jest.fn() };
    const controller = new McpPlacementController(
      service as unknown as PlacementService,
      registry as never,
      { enabled: true } as WorkspaceConfig,
    );
    await expect(
      controller.rollback('c1', 'p1', { actor: tokenUser, ip: '10.2.2.2' } as never),
    ).resolves.toEqual({ id: 'r1' });
    expect(registry.get).toHaveBeenCalledWith('c1');
    expect(service.rollbackAction).toHaveBeenCalledWith('c1', 'p1', {
      actor: { userId: 'u2', email: 'agent@example.com', via: 'token', tokenId: 't1' },
      ip: '10.2.2.2',
      source: 'mcp',
      recorded: expect.any(Function),
    });
  });

  it('answers 409 with the reason to an agent rolling back a move it cannot', async () => {
    const service = {
      rollbackAction: jest
        .fn()
        .mockResolvedValue({ status: 'cannot_roll_back', reason: 'ranges_moved' }),
      recordFailure: jest.fn(),
    };
    const controller = new McpPlacementController(
      service as unknown as PlacementService,
      { get: jest.fn() } as never,
    );
    await expect(
      controller.rollback('c1', 'p1', { actor: null, ip: '' } as never),
    ).rejects.toMatchObject({ status: 409, response: { reason: 'ranges_moved' } });
  });

  it('answers 409 plan_changed to an agent with stale moves', async () => {
    const service = {
      approveAction: jest.fn().mockResolvedValue({ status: 'changed', reason: 'plan_changed' }),
      recordFailure: jest.fn(),
    };
    const controller = new McpPlacementController(
      service as unknown as PlacementService,
      { get: jest.fn() } as never,
    );
    await expect(
      controller.approve('c1', 'p1', { moves: [{ targetShardId: 'c', ranges: [[0, 1]] }] }, {
        actor: null,
        ip: '',
      } as never),
    ).rejects.toMatchObject({ status: 409, response: { reason: 'plan_changed' } });
  });

  it('lists the actions of an instance', async () => {
    const service = {
      listActions: jest.fn().mockResolvedValue({ items: [], nextCursor: null }),
    };
    const controller = new McpPlacementController(
      service as unknown as PlacementService,
      { get: jest.fn() } as never,
    );
    await expect(
      controller.listActions('c1', { state: 'proposed' }, { actor: null } as never),
    ).resolves.toEqual({ items: [], nextCursor: null });
    expect(service.listActions).toHaveBeenCalledWith('c1', { states: ['proposed'] });
  });
});
