import {
  CanActivate,
  ConflictException,
  Controller,
  Delete,
  ExecutionContext,
  ForbiddenException,
  Get,
  NotFoundException,
  HttpCode,
  Injectable,
  Param,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Actor } from '@betterdb/shared';
import type { RequestWithActor } from '../auth/guards/actor.guard';
import { AllowMembers } from '../auth/guards/roles.decorator';
import { markActivityRecorded } from './activity-actions';
import { ActivityInterceptor } from './activity.interceptor';
import { ActivityService } from './activity.service';

const admin: Actor = {
  userId: 'u1',
  email: 'owner@example.com',
  role: 'admin',
  isOwner: true,
  via: 'session',
  tokenId: null,
};

@Injectable()
class HeaderActorGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<RequestWithActor>();
    request.actor = request.headers['x-test-actor'] === 'admin' ? admin : null;
    return true;
  }
}

@Controller('connections')
class ConnectionsStubController {
  @Post()
  create(): { id: string } {
    return { id: 'c1' };
  }

  @Delete(':id')
  @HttpCode(204)
  remove(): void {
    return undefined;
  }

  @Post('fail')
  fail(): never {
    throw new ConflictException('nope');
  }

  @Post('raw')
  raw(@Req() req: FastifyRequest, @Res() reply: FastifyReply): void {
    reply.status(202).send({ accepted: req.method });
  }

  @Get()
  list(): string[] {
    return [];
  }

  @Post('query')
  @AllowMembers()
  query(): { ok: true } {
    return { ok: true };
  }
}

@Controller('anomaly')
class AnomalyStubController {
  @Post('hot-shards/:shardId/rebalance')
  run(@Param('shardId') shardId: string): { sourceShardId: string } {
    if (shardId === 'blocked') throw new ForbiddenException({ blockedBy: 'flag_off' });
    return { sourceShardId: shardId };
  }

  @Post('slot-rebalance/cancel')
  @HttpCode(200)
  cancel(): { state: string } {
    return { state: 'running' };
  }

  @Post('placement/actions/:id/approve')
  @HttpCode(200)
  approve(@Param('id') id: string, @Req() req: FastifyRequest): { id: string } {
    if (id === 'missing') throw new NotFoundException();
    markActivityRecorded(req);
    return { id };
  }

  @Post('placement/pause')
  @HttpCode(200)
  pause(): { connectionId: string } {
    return { connectionId: 'seed' };
  }
}

@Controller('mcp')
class McpStubController {
  @Post('instance/:id/placement/actions/:actionId/reject')
  @HttpCode(200)
  reject(@Req() req: FastifyRequest): { id: string } {
    markActivityRecorded(req);
    throw new ConflictException({ reason: 'not_proposed' });
  }
}

@Controller('auth')
class AuthStubController {
  @Post('sign-in/email')
  signIn(): { ok: true } {
    return { ok: true };
  }
}

describe('ActivityInterceptor', () => {
  let app: NestFastifyApplication;
  let record: jest.Mock;

  beforeAll(async () => {
    record = jest.fn().mockResolvedValue(undefined);
    const moduleRef = await Test.createTestingModule({
      controllers: [
        ConnectionsStubController,
        AnomalyStubController,
        AuthStubController,
        McpStubController,
      ],
      providers: [
        { provide: ActivityService, useValue: { record } },
        { provide: APP_GUARD, useClass: HeaderActorGuard },
        { provide: APP_INTERCEPTOR, useClass: ActivityInterceptor },
      ],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.setGlobalPrefix('api');
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    record.mockClear();
  });

  async function settle(): Promise<void> {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }

  it('records a mapped mutation with the created id, connection header and default 201', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/connections',
      headers: { 'x-test-actor': 'admin', 'x-connection-id': 'conn-9' },
      payload: {},
    });
    expect(response.statusCode).toBe(201);
    await settle();
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith({
      actor: { userId: 'u1', email: 'owner@example.com', via: 'session', tokenId: null },
      action: 'connection.create',
      statusCode: 201,
      ip: '127.0.0.1',
      connectionId: 'conn-9',
      targetType: 'connection',
      targetId: 'c1',
      details: { method: 'POST', path: '/connections' },
    });
  });

  it('records the reply status set from @HttpCode and the route param as the target', async () => {
    await app.inject({
      method: 'DELETE',
      url: '/api/connections/c7',
      headers: { 'x-test-actor': 'admin' },
    });
    await settle();
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'connection.delete',
        statusCode: 204,
        targetType: 'connection',
        targetId: 'c7',
        connectionId: null,
        details: { method: 'DELETE', path: '/connections/c7' },
      }),
    );
  });

  it('records the HttpException status when the handler throws', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/connections/fail',
      headers: { 'x-test-actor': 'admin' },
      payload: {},
    });
    expect(response.statusCode).toBe(409);
    await settle();
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'POST /connections/fail', statusCode: 409 }),
    );
  });

  it('records a slot rebalance run and cancel against the source shard', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/anomaly/hot-shards/a0000000/rebalance',
      headers: { 'x-test-actor': 'admin', 'x-connection-id': 'conn-9' },
      payload: { moves: [] },
    });
    await app.inject({
      method: 'POST',
      url: '/api/anomaly/slot-rebalance/cancel',
      headers: { 'x-test-actor': 'admin', 'x-connection-id': 'conn-9' },
      payload: { sourceShardId: 'a0000000' },
    });
    await settle();
    expect(record.mock.calls.map(([entry]) => entry)).toEqual([
      expect.objectContaining({
        action: 'slot_rebalance.run',
        statusCode: 201,
        connectionId: 'conn-9',
        targetType: 'shard',
        targetId: 'a0000000',
      }),
      expect.objectContaining({
        action: 'slot_rebalance.cancel',
        statusCode: 200,
        targetType: 'shard',
        targetId: 'a0000000',
      }),
    ]);
  });

  it('records a 403 that the route itself answers', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/anomaly/hot-shards/blocked/rebalance',
      headers: { 'x-test-actor': 'admin' },
      payload: { moves: [] },
    });
    expect(response.statusCode).toBe(403);
    await settle();
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'slot_rebalance.run', statusCode: 403, targetId: 'blocked' }),
    );
  });

  it('reads the status from the reply when the handler sent it directly', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/connections/raw',
      headers: { 'x-test-actor': 'admin' },
      payload: {},
    });
    await settle();
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'POST /connections/raw', statusCode: 202 }),
    );
  });

  it('leaves a request whose row the service wrote, whatever its outcome', async () => {
    const approved = await app.inject({
      method: 'POST',
      url: '/api/anomaly/placement/actions/p1/approve',
      headers: { 'x-test-actor': 'admin' },
      payload: {},
    });
    const rejected = await app.inject({
      method: 'POST',
      url: '/api/mcp/instance/seed/placement/actions/p1/reject',
      headers: { 'x-test-actor': 'admin' },
      payload: {},
    });
    expect([approved.statusCode, rejected.statusCode]).toEqual([200, 409]);
    await settle();
    expect(record).not.toHaveBeenCalled();
  });

  it('records a placement request the service did not record', async () => {
    const missing = await app.inject({
      method: 'POST',
      url: '/api/anomaly/placement/actions/missing/approve',
      headers: { 'x-test-actor': 'admin' },
      payload: {},
    });
    const paused = await app.inject({
      method: 'POST',
      url: '/api/anomaly/placement/pause',
      headers: { 'x-test-actor': 'admin' },
      payload: {},
    });
    expect([missing.statusCode, paused.statusCode]).toEqual([404, 200]);
    await settle();
    expect(
      record.mock.calls.map(([input]) => [
        input.action,
        input.statusCode,
        input.targetType,
        input.targetId,
      ]),
    ).toEqual([
      ['placement.action.approve', 404, 'placement_action', 'missing'],
      ['placement.paused', 200, 'connection', 'seed'],
    ]);
  });

  it('skips reads, anonymous requests and public paths', async () => {
    await app.inject({
      method: 'GET',
      url: '/api/connections',
      headers: { 'x-test-actor': 'admin' },
    });
    await app.inject({ method: 'POST', url: '/api/connections', payload: {} });
    await app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      headers: { 'x-test-actor': 'admin' },
      payload: {},
    });
    await settle();
    expect(record).not.toHaveBeenCalled();
  });

  it('skips routes decorated @AllowMembers()', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/connections/query',
      headers: { 'x-test-actor': 'admin' },
      payload: {},
    });
    expect(response.statusCode).toBe(201);
    await settle();
    expect(record).not.toHaveBeenCalled();
  });
});
