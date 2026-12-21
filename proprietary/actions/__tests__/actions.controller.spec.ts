import { APP_GUARD } from '@nestjs/core';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { Actor } from '@betterdb/shared';
import { MutationGuard } from '@app/auth/guards/mutation.guard';
import { WORKSPACE_CONFIG, type WorkspaceConfig } from '@app/auth/workspace-config';
import { LicenseGuard, Feature } from '@proprietary/licenses';
import { ActionsController } from '../actions.controller';
import { ActionsService } from '../actions.service';
import { OPERATOR_DRIFT, type OperatorDriftService } from '../operators/operator-drift.service';
import { configSetAction } from './action-fixtures';

const ID = 'act:0b5c1f9e-3f1a-4c1d-9d1e-2f3a4b5c6d7e';

const approvedAction = configSetAction({
  id: ID,
  state: 'approved',
  approvedBy: {
    source: 'ui',
    userId: 'u1',
    email: 'admin@example.com',
    via: 'session',
    tokenId: null,
  },
});

function service() {
  return {
    seedOf: jest.fn((id: string) => id),
    kinds: jest.fn().mockResolvedValue([]),
    setMode: jest.fn().mockResolvedValue({ kind: 'config_set', mode: 'approve' }),
    inbox: jest.fn().mockResolvedValue({
      items: [{ id: `action:${ID}`, action: { ...approvedAction, gate: null, revertible: false } }],
      nextCursor: null,
      openCount: 1,
    }),
    view: jest.fn().mockResolvedValue({ ...approvedAction, gate: null, revertible: false }),
    approve: jest.fn().mockResolvedValue({ status: 'approved', action: approvedAction }),
    reject: jest.fn().mockResolvedValue({ status: 'rejected', action: approvedAction }),
    revert: jest
      .fn()
      .mockResolvedValue({ status: 'reverting', original: approvedAction, revert: approvedAction }),
    ignores: jest.fn().mockResolvedValue([
      {
        connectionId: 'c1',
        kind: 'config_set',
        key: 'loglevel',
        createdAt: 1,
        createdBy: 'u1',
        label: 'loglevel',
      },
    ]),
    ignore: jest.fn().mockResolvedValue({
      status: 'ignored',
      ignore: {
        connectionId: 'c1',
        kind: 'config_set',
        key: 'loglevel',
        createdAt: 1,
        createdBy: 'u1',
        label: 'loglevel',
      },
    }),
    removeIgnore: jest.fn().mockResolvedValue(true),
    record: jest.fn(),
  };
}

const actor = (role: Actor['role']): Actor => ({
  userId: role,
  email: `${role}@x`,
  role,
  isOwner: false,
  via: 'session',
  tokenId: null,
});

describe('ActionsController', () => {
  it('requires the anomaly detection licence feature on every route', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, ActionsController)).toContain(LicenseGuard);
    expect(Reflect.getMetadata('requiredFeature', ActionsController)).toBe(
      Feature.ANOMALY_DETECTION,
    );
  });

  describe('over HTTP', () => {
    let app: NestFastifyApplication;
    let actions: ReturnType<typeof service>;
    let signedIn: Actor | undefined;
    let drift: { view: jest.Mock };
    const headers = { 'x-connection-id': 'c1' };

    beforeEach(async () => {
      actions = service();
      drift = { view: jest.fn().mockResolvedValue({ status: 'not_managed', entries: [] }) };
      signedIn = actor('admin');
      const mod = await Test.createTestingModule({
        controllers: [ActionsController],
        providers: [
          { provide: ActionsService, useValue: actions },
          { provide: OPERATOR_DRIFT, useValue: drift },
          { provide: WORKSPACE_CONFIG, useValue: { enabled: true } as WorkspaceConfig },
          { provide: APP_GUARD, useClass: MutationGuard },
        ],
      })
        .overrideGuard(LicenseGuard)
        .useValue({ canActivate: () => true })
        .compile();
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

    it('accepts an id with a colon, encoded or not', async () => {
      const encoded = await app.inject({
        method: 'GET',
        url: `/actions/${encodeURIComponent(ID)}`,
        headers,
      });
      expect(encoded.statusCode).toBe(200);
      expect(actions.view).toHaveBeenLastCalledWith('c1', ID);
      const raw = await app.inject({
        method: 'POST',
        url: `/actions/${ID}/approve`,
        headers,
        payload: {},
      });
      expect(raw.statusCode).toBe(200);
      expect(actions.approve).toHaveBeenCalledWith('c1', ID, {}, expect.anything());
    });

    it('passes the persist choice through', async () => {
      await app.inject({
        method: 'POST',
        url: `/actions/${encodeURIComponent(ID)}/approve`,
        headers,
        payload: { persist: true },
      });
      expect(actions.approve).toHaveBeenCalledWith('c1', ID, { persist: true }, expect.anything());
    });

    it('passes the value and patch-anyway choices through', async () => {
      await app.inject({
        method: 'POST',
        url: `/actions/${encodeURIComponent(ID)}/approve`,
        headers,
        payload: { value: '256', patchAnyway: true },
      });
      expect(actions.approve).toHaveBeenCalledWith(
        'c1',
        ID,
        { value: '256', patchAnyway: true },
        expect.anything(),
      );
    });

    it("reads the operator's drift for the connection's seed", async () => {
      actions.seedOf.mockReturnValueOnce('seed');
      const res = await app.inject({ method: 'GET', url: '/actions/operator-drift', headers });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: 'not_managed', entries: [] });
      expect(drift.view).toHaveBeenCalledWith('seed');
    });

    it.each([
      ['POST', `/actions/${encodeURIComponent(ID)}/approve`, { value: 256 }],
      ['POST', `/actions/${encodeURIComponent(ID)}/approve`, { value: 'x'.repeat(65) }],
      ['POST', `/actions/${encodeURIComponent(ID)}/approve`, { patchAnyway: 'yes' }],
      ['PUT', '/actions/kinds/config_set/mode', { mode: 'turbo' }],
      ['PUT', '/actions/kinds/config_set/mode', {}],
      ['PUT', '/actions/kinds/delete_everything/mode', { mode: 'approve' }],
      ['POST', `/actions/${encodeURIComponent(ID)}/approve`, { persist: 'yes' }],
      ['POST', `/actions/${encodeURIComponent(ID)}/approve`, { other: true }],
      ['POST', `/actions/${encodeURIComponent(ID)}/reject`, { reason: 7 }],
      ['POST', `/actions/${encodeURIComponent(ID)}/reject`, { reason: 'x'.repeat(501) }],
      ['POST', `/actions/${encodeURIComponent(ID)}/reject`, { ignore: 'yes' }],
      ['GET', '/actions/inbox?open=maybe', undefined],
      ['GET', '/actions/inbox?limit=0', undefined],
      ['GET', '/actions/inbox?limit=201', undefined],
    ] as const)('answers 400 to %s %s %j', async (method, url, payload) => {
      const res = await app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
      expect(res.statusCode).toBe(400);
      expect(actions.setMode).not.toHaveBeenCalled();
      expect(actions.approve).not.toHaveBeenCalled();
      expect(actions.reject).not.toHaveBeenCalled();
      expect(actions.inbox).not.toHaveBeenCalled();
    });

    it('records a refused request the service never saw', async () => {
      await app.inject({
        method: 'POST',
        url: `/actions/${encodeURIComponent(ID)}/approve`,
        headers,
        payload: { persist: 'yes' },
      });
      expect(actions.record).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'action.approve', statusCode: 400, targetId: ID }),
      );
    });

    it.each([
      [{ status: 'not_found' }, 404],
      [{ status: 'not_proposed', state: 'rejected' }, 409],
      [{ status: 'stale', message: 'gone' }, 409],
      [{ status: 'blocked', blockedBy: 'mode', blockers: [{ kind: 'mode', detail: 'x' }] }, 403],
    ])('maps the approval result %j to %d', async (result, code) => {
      actions.approve.mockResolvedValue(result);
      const res = await app.inject({
        method: 'POST',
        url: `/actions/${encodeURIComponent(ID)}/approve`,
        headers,
      });
      expect(res.statusCode).toBe(code);
      if (code === 403)
        expect(res.json()).toMatchObject({ blockedBy: 'mode', blockers: [{ kind: 'mode' }] });
    });

    it('maps mode refusals to 400 and 409', async () => {
      actions.setMode.mockResolvedValueOnce({
        status: 'bad_mode',
        message: 'Auto is not available for this kind yet.',
      });
      const auto = await app.inject({
        method: 'PUT',
        url: '/actions/kinds/config_set/mode',
        headers,
        payload: { mode: 'auto' },
      });
      expect(auto.statusCode).toBe(400);
      expect(auto.json().message).toBe('Auto is not available for this kind yet.');
      actions.setMode.mockResolvedValueOnce({
        status: 'mode_unavailable',
        blockedBy: 'flag_off',
        detail: 'Set it.',
      });
      const above = await app.inject({
        method: 'PUT',
        url: '/actions/kinds/config_set/mode',
        headers,
        payload: { mode: 'approve' },
      });
      expect(above.statusCode).toBe(409);
      expect(above.json()).toEqual({ blockedBy: 'flag_off', detail: 'Set it.' });
    });

    it('refuses Auto without the licence with 402, as for slot moves', async () => {
      actions.setMode.mockResolvedValueOnce({
        status: 'mode_unavailable',
        blockedBy: 'tier',
        detail: 'Auto for actions needs an Enterprise licence.',
      });
      const refused = await app.inject({
        method: 'PUT',
        url: '/actions/kinds/config_set/mode',
        headers,
        payload: { mode: 'auto', confirmName: 'prod' },
      });
      expect(refused.statusCode).toBe(402);
      expect(refused.json()).toMatchObject({
        blockedBy: 'tier',
        detail: 'Auto for actions needs an Enterprise licence.',
        feature: 'actionsAuto',
        requiredTier: 'Enterprise',
      });
    });

    it('reads the inbox query', async () => {
      await app.inject({
        method: 'GET',
        url: '/actions/inbox?open=false&kind=config_set,slot_move&limit=10&cursor=abc',
        headers,
      });
      expect(actions.inbox).toHaveBeenCalledWith('c1', {
        open: false,
        kinds: ['config_set', 'slot_move'],
        cursor: 'abc',
        limit: 10,
      });
    });

    it('refuses a member on every write itself, since cloud mode has no mutation guard', async () => {
      const controller = new ActionsController(
        actions as unknown as ActionsService,
        drift as unknown as OperatorDriftService,
      );
      const member = { actor: actor('member'), ip: '' };
      await expect(
        controller.setMode('seed', 'migration_cancel', { mode: 'observe' }, member),
      ).rejects.toMatchObject({ status: 403 });
      await expect(controller.reject('seed', ID, {}, member)).rejects.toMatchObject({
        status: 403,
      });
      expect(actions.setMode).not.toHaveBeenCalled();
      expect(actions.reject).not.toHaveBeenCalled();
      await controller.setMode(
        'seed',
        'migration_cancel',
        { mode: 'observe' },
        {
          actor: null,
          ip: '',
        },
      );
      expect(actions.setMode).toHaveBeenCalledTimes(1);
    });

    it('hides approver emails from members and blocks their writes', async () => {
      signedIn = actor('member');
      const read = await app.inject({
        method: 'GET',
        url: `/actions/${encodeURIComponent(ID)}`,
        headers,
      });
      expect(read.json().approvedBy.email).toBeNull();
      const inbox = await app.inject({ method: 'GET', url: '/actions/inbox', headers });
      expect(inbox.json().items[0].action.approvedBy.email).toBeNull();
      const write = await app.inject({
        method: 'POST',
        url: `/actions/${encodeURIComponent(ID)}/reject`,
        headers,
      });
      expect(write.statusCode).toBe(403);
      expect(actions.reject).not.toHaveBeenCalled();
      signedIn = actor('admin');
      const admin = await app.inject({
        method: 'GET',
        url: `/actions/${encodeURIComponent(ID)}`,
        headers,
      });
      expect(admin.json().approvedBy.email).toBe('admin@example.com');
    });

    it('shows who turned on Auto by email to admins only, and passes the typed name and address on', async () => {
      const optIn = { userId: 'u1', email: 'ops@example.com', at: 1, host: 'h', port: 1 };
      actions.kinds.mockResolvedValue([{ kind: 'config_set', autoOptIn: optIn }]);
      signedIn = actor('member');
      const member = await app.inject({ method: 'GET', url: '/actions/kinds', headers });
      expect(member.json()[0].autoOptIn).toEqual({ ...optIn, email: null });
      signedIn = actor('admin');
      const admin = await app.inject({ method: 'GET', url: '/actions/kinds', headers });
      expect(admin.json()[0].autoOptIn).toEqual(optIn);
      await app.inject({
        method: 'PUT',
        url: '/actions/kinds/config_set/mode',
        headers,
        payload: { mode: 'auto', confirmName: 'prod', confirmAddress: '10.0.0.1:6379' },
      });
      expect(actions.setMode).toHaveBeenLastCalledWith(
        'c1',
        'config_set',
        'auto',
        expect.anything(),
        'prod',
        '10.0.0.1:6379',
      );
    });

    it('passes the choice to stop proposing through a rejection', async () => {
      await app.inject({
        method: 'POST',
        url: `/actions/${encodeURIComponent(ID)}/reject`,
        headers,
        payload: { reason: 'on purpose', ignore: true },
      });
      expect(actions.reject).toHaveBeenCalledWith('c1', ID, 'on purpose', expect.anything(), {
        ignore: true,
      });
      actions.reject.mockResolvedValueOnce({
        status: 'not_ignorable',
        message: 'This kind of action cannot be switched off.',
      });
      const refused = await app.inject({
        method: 'POST',
        url: `/actions/${encodeURIComponent(ID)}/reject`,
        headers,
        payload: { ignore: true },
      });
      expect(refused.statusCode).toBe(400);
    });

    it('lists, adds and removes what is not proposed, and does not read ignores as an action id', async () => {
      const list = await app.inject({ method: 'GET', url: '/actions/ignores', headers });
      expect(list.statusCode).toBe(200);
      expect(list.json()).toEqual([expect.objectContaining({ key: 'loglevel' })]);
      expect(actions.view).not.toHaveBeenCalled();
      const added = await app.inject({
        method: 'POST',
        url: `/actions/${encodeURIComponent(ID)}/ignore`,
        headers,
      });
      expect(added.statusCode).toBe(200);
      expect(actions.ignore).toHaveBeenCalledWith('c1', ID, expect.anything());
      const removed = await app.inject({
        method: 'DELETE',
        url: '/actions/ignores/config_set/loglevel',
        headers,
      });
      expect(removed.statusCode).toBe(200);
      expect(actions.removeIgnore).toHaveBeenCalledWith(
        'c1',
        'config_set',
        'loglevel',
        expect.anything(),
      );
      actions.removeIgnore.mockResolvedValueOnce(false);
      const missing = await app.inject({
        method: 'DELETE',
        url: '/actions/ignores/config_set/loglevel',
        headers,
      });
      expect(missing.statusCode).toBe(404);
      expect(actions.record).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'action.ignore.remove', statusCode: 404 }),
      );
    });

    it('blocks a member from changing what is not proposed', async () => {
      signedIn = actor('member');
      const removed = await app.inject({
        method: 'DELETE',
        url: '/actions/ignores/config_set/loglevel',
        headers,
      });
      expect(removed.statusCode).toBe(403);
      const added = await app.inject({
        method: 'POST',
        url: `/actions/${encodeURIComponent(ID)}/ignore`,
        headers,
      });
      expect(added.statusCode).toBe(403);
      expect(actions.removeIgnore).not.toHaveBeenCalled();
      expect(actions.ignore).not.toHaveBeenCalled();
    });

    it('returns both actions on a revert', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/actions/${encodeURIComponent(ID)}/revert`,
        headers,
      });
      expect(res.statusCode).toBe(200);
      expect(Object.keys(res.json())).toEqual(['original', 'revert']);
    });
  });
});
