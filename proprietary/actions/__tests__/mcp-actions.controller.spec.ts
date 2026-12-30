import { NotFoundException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { Actor } from '@betterdb/shared';
import { AgentTokenGuard, MCP_TOKEN_SERVICE } from '@app/common/guards/agent-token.guard';
import { ConnectionRegistry } from '@app/connections/connection-registry.service';
import { Feature, LicenseGuard } from '@proprietary/licenses';
import { ActionsService } from '../actions.service';
import { InboxCursorInvalid } from '../inbox-sources';
import { McpActionsController } from '../mcp-actions.controller';
import { configSetAction } from './action-fixtures';

const ID = 'act:0b5c1f9e-3f1a-4c1d-9d1e-2f3a4b5c6d7e';
const EMAIL = 'admin@example.com';

const view = {
  ...configSetAction({
    id: ID,
    state: 'approved',
    approvedBy: { source: 'ui', userId: 'u1', email: EMAIL, via: 'session', tokenId: null },
  }),
  gate: null,
  revertible: false,
};
const optIn = { userId: 'u1', email: EMAIL, at: 1, host: 'h', port: 1 };

const actor = (role: Actor['role']): Actor => ({
  userId: role,
  email: `${role}@x`,
  role,
  isOwner: false,
  via: 'token',
  tokenId: 't1',
});

describe('McpActionsController', () => {
  let app: NestFastifyApplication;
  let actions: { inbox: jest.Mock; kinds: jest.Mock; view: jest.Mock };
  let registry: { get: jest.Mock };
  let caller: Actor | null;

  beforeEach(async () => {
    caller = actor('admin');
    registry = { get: jest.fn() };
    actions = {
      inbox: jest.fn().mockResolvedValue({
        items: [
          { id: `action:${ID}`, source: 'action', sourceId: ID, action: view },
          { id: 'placement:p1', source: 'placement', sourceId: 'p1', action: null },
        ],
        nextCursor: 'next',
        openCount: 2,
      }),
      kinds: jest.fn().mockResolvedValue([
        { kind: 'config_set', autoOptIn: optIn },
        { kind: 'slot_move', autoOptIn: null },
      ]),
      view: jest.fn().mockResolvedValue(view),
    };
    const mod = await Test.createTestingModule({
      controllers: [McpActionsController],
      providers: [
        { provide: ActionsService, useValue: actions },
        { provide: ConnectionRegistry, useValue: registry },
        {
          provide: MCP_TOKEN_SERVICE,
          useValue: { validateToken: async (raw: string) => ({ valid: raw === 'good' }) },
        },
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
        (req as { actor: Actor | null }).actor = caller;
      });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  afterEach(async () => app.close());

  const get = (path: string, token = 'good') =>
    app.inject({
      method: 'GET',
      url: `/mcp/instance/c1/actions/${path}`,
      headers: { authorization: `Bearer ${token}` },
    });

  it('requires an agent token and the anomaly detection licence feature', async () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, McpActionsController)).toEqual([
      AgentTokenGuard,
      LicenseGuard,
    ]);
    expect(Reflect.getMetadata('requiredFeature', McpActionsController)).toBe(
      Feature.ANOMALY_DETECTION,
    );
    expect((await get('inbox', 'bad')).statusCode).toBe(401);
    expect(actions.inbox).not.toHaveBeenCalled();
  });

  it('serves inbox and kinds from their own routes, not as an action id', async () => {
    expect((await get('inbox')).statusCode).toBe(200);
    expect((await get('kinds')).statusCode).toBe(200);
    expect(actions.view).not.toHaveBeenCalled();
    expect((await get(encodeURIComponent(ID))).json().id).toBe(ID);
    expect(actions.view).toHaveBeenCalledWith('c1', ID);
  });

  it('passes the inbox filters on and returns the page', async () => {
    const res = await get('inbox?open=false&kind=config_set,bgsave_retry&limit=10&cursor=abc');
    expect(actions.inbox).toHaveBeenCalledWith('c1', {
      open: false,
      kinds: ['config_set', 'bgsave_retry'],
      limit: 10,
      cursor: 'abc',
    });
    expect(res.json()).toMatchObject({ nextCursor: 'next', openCount: 2 });
    expect(res.json().items[1].action).toBeNull();
  });

  it('lists open items, 50 a page, by default', async () => {
    await get('inbox');
    expect(actions.inbox).toHaveBeenCalledWith('c1', {
      open: true,
      kinds: undefined,
      limit: 50,
      cursor: undefined,
    });
  });

  it.each(['limit=0', 'limit=201', 'open=maybe', 'kind=a&kind=b'])(
    'answers 400 to ?%s without reading the inbox',
    async (query) => {
      expect((await get(`inbox?${query}`)).statusCode).toBe(400);
      expect(actions.inbox).not.toHaveBeenCalled();
    },
  );

  it('answers 400 to a cursor that is not valid', async () => {
    actions.inbox.mockRejectedValue(new InboxCursorInvalid('cursor is not valid'));
    const res = await get('inbox?cursor=zzz');
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toBe('cursor is not valid');
  });

  it.each(['inbox', 'kinds', ID])('answers 404 to an unknown instance on %s', async (path) => {
    registry.get.mockImplementation(() => {
      throw new NotFoundException("Connection 'c1' not found.");
    });
    const res = await get(path);
    expect(res.statusCode).toBe(404);
    expect(res.json().message).toBe("Connection 'c1' not found.");
    expect(actions.inbox).not.toHaveBeenCalled();
    expect(actions.kinds).not.toHaveBeenCalled();
    expect(actions.view).not.toHaveBeenCalled();
  });

  it('answers 404 with the id when the action is not on the instance', async () => {
    actions.view.mockResolvedValue(null);
    const res = await get(ID);
    expect(res.statusCode).toBe(404);
    expect(res.json().message).toContain(ID);
  });

  it.each([
    ['inbox', 'inbox', 'Failed to read the actions inbox'],
    ['kinds', 'kinds', 'Failed to read the kinds of action'],
    ['view', ID, 'Failed to read the action'],
  ] as const)('hides the cause of a failed %s read', async (method, path, message) => {
    actions[method].mockRejectedValue(new Error('storage at 10.0.0.1 is down'));
    const res = await get(path);
    expect(res.statusCode).toBe(500);
    expect(res.json().message).toBe(message);
  });

  // Cloud mode leaves /mcp requests without an actor, whoever holds the token.
  it.each([
    ['an admin', actor('admin'), EMAIL],
    ['a member', actor('member'), null],
    ['a token without an actor', null, null],
  ])('shows emails to %s as expected', async (_name, who, email) => {
    caller = who;
    expect((await get('inbox')).json().items[0].action.approvedBy.email).toBe(email);
    expect((await get(ID)).json().approvedBy.email).toBe(email);
    const [native, slotMove] = (await get('kinds')).json();
    expect(native.autoOptIn).toEqual({ ...optIn, email });
    expect(slotMove.autoOptIn).toBeNull();
  });
});
