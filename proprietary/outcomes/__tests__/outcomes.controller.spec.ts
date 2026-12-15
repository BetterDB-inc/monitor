import { BadRequestException } from '@nestjs/common';
import type { Actor, OutcomePage, OutcomeRecord } from '@betterdb/shared';
import type { WorkspaceConfig } from '@app/auth/workspace-config';
import { OutcomeParamsError } from '../outcome-cursor';
import { OutcomesController } from '../outcomes.controller';
import type { OutcomesService } from '../outcomes.service';

const record = (actor: OutcomeRecord['actor']): OutcomeRecord => ({
  id: 'placement:a1',
  source: 'placement',
  sourceId: 'a1',
  connectionId: 'c1',
  kind: 'slot_move',
  title: 'Moved slots off shard abc',
  detail: null,
  trigger: 'approved',
  actor,
  startedAt: 1,
  endedAt: null,
  verifiedAt: null,
  verdict: 'pending',
  metric: null,
  revertedBySourceId: null,
  link: '/cluster',
});

const page = (): OutcomePage => ({
  items: [
    record({ userId: 'u1', email: 'ops@example.com', via: 'session' }),
    record({ userId: 'ops@example.com', email: 'ops@example.com', via: 'unknown' }),
    record(null),
  ],
  nextCursor: null,
  sources: [],
  from: 0,
  to: 1,
});

const actor = (role: Actor['role']) => ({ actor: { role } as Actor });

function setup(mode: WorkspaceConfig['mode'] = 'self-hosted') {
  const service = {
    list: jest.fn(async () => page()),
    summary: jest.fn(async () => ({ total: 0 })),
  };
  const controller = new OutcomesController(
    service as unknown as OutcomesService,
    { mode, enabled: mode === 'self-hosted' } as WorkspaceConfig,
  );
  return { service, controller };
}

describe('OutcomesController.list', () => {
  it('parses the query', async () => {
    const { service, controller } = setup();
    await controller.list(
      'c1',
      {
        from: '10',
        to: '20',
        kind: 'slot_move,bulk_delete',
        verdict: 'improved,worse',
        cursor: 'abc',
        limit: '5',
      },
      actor('admin'),
    );
    expect(service.list).toHaveBeenCalledWith('c1', {
      from: 10,
      to: 20,
      kinds: ['slot_move', 'bulk_delete'],
      verdicts: ['improved', 'worse'],
      cursor: 'abc',
      limit: 5,
    });
  });

  it('turns a range into a start by the server clock, and lets an explicit start win', async () => {
    const { service, controller } = setup();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    await controller.list('c1', { range: '600000' }, actor('admin'));
    expect(service.list).toHaveBeenLastCalledWith('c1', { from: 400_000, to: 1_000_000 });
    await controller.list('c1', { range: '600000', from: '10' }, actor('admin'));
    expect(service.list).toHaveBeenLastCalledWith('c1', { from: 10 });
    await controller.list('c1', { range: '600000', to: '20' }, actor('admin'));
    expect(service.list).toHaveBeenLastCalledWith('c1', { to: 20 });
    await controller.summary('c1', { range: '600000' });
    expect(service.summary).toHaveBeenLastCalledWith('connection', 'c1', 400_000, 1_000_000);
    clock.mockRestore();
    await expect(controller.list('c1', { range: 'soon' }, actor('admin'))).rejects.toMatchObject({
      status: 400,
    });
  });

  it('passes no filters for an empty query', async () => {
    const { service, controller } = setup();
    await controller.list('c1', {}, actor('admin'));
    expect(service.list).toHaveBeenCalledWith('c1', {});
  });

  it.each([
    ['a kind given twice', { kind: ['slot_move', 'bulk_delete'] }, /kind must be given once/],
    ['an unknown kind', { kind: 'slot_move,teleport' }, /kind must be among: slot_move/],
    ['an unknown verdict', { verdict: 'great' }, /verdict must be among: improved/],
    ['a verdict given twice', { verdict: ['improved', 'worse'] }, /verdict must be given once/],
    ['a non-numeric from', { from: 'yesterday' }, /from must be a whole number/],
    ['a negative to', { to: '-5' }, /to must be a whole number/],
    ['a fractional from', { from: '1.5' }, /from must be a whole number/],
    ['a from given twice', { from: ['1', '2'] }, /from must be given once/],
    ['a zero limit', { limit: '0' }, /limit must be a whole number from 1/],
    ['a cursor given twice', { cursor: ['a', 'b'] }, /cursor must be given once/],
  ])('answers 400 for %s', async (_name, query, message) => {
    const { controller } = setup();
    const call = controller.list('c1', query, actor('admin'));
    await expect(call).rejects.toThrow(BadRequestException);
    await expect(call).rejects.toThrow(message);
  });

  it('answers 400 when the service refuses the parameters', async () => {
    const { service, controller } = setup();
    service.list.mockRejectedValueOnce(new OutcomeParamsError('Invalid cursor'));
    await expect(controller.list('c1', { cursor: 'x' }, actor('admin'))).rejects.toThrow(
      BadRequestException,
    );
  });

  it('removes actor emails for a member', async () => {
    const { controller } = setup();
    const result = await controller.list('c1', {}, actor('member'));
    expect(result.items.map((each) => each.actor)).toEqual([
      { userId: 'u1', email: null, via: 'session' },
      { userId: 'unknown', email: null, via: 'unknown' },
      null,
    ]);
  });

  it('removes actor emails for a request without an actor while sign-in is on', async () => {
    const { controller } = setup();
    const result = await controller.list('c1', {}, { actor: null });
    expect(result.items[0].actor?.email).toBeNull();
  });

  it('removes actor emails for a cloud member', async () => {
    const { controller } = setup('cloud');
    const result = await controller.list('c1', {}, actor('member'));
    expect(result.items[0].actor?.email).toBeNull();
  });

  it('keeps actor emails for an admin', async () => {
    const { controller } = setup();
    const result = await controller.list('c1', {}, actor('admin'));
    expect(result.items).toEqual(page().items);
  });

  it('keeps actor emails with sign-in disabled', async () => {
    const { controller } = setup('disabled');
    const result = await controller.list('c1', {}, { actor: null });
    expect(result.items).toEqual(page().items);
  });
});

describe('OutcomesController.summary', () => {
  it('reads one connection by default', async () => {
    const { service, controller } = setup();
    await controller.summary('c1', { from: '5', to: '9' });
    expect(service.summary).toHaveBeenCalledWith('connection', 'c1', 5, 9);
  });

  it('reads all connections without a connection header', async () => {
    const { service, controller } = setup();
    await controller.summary(undefined, { scope: 'all' });
    expect(service.summary).toHaveBeenCalledWith('all', null, undefined, undefined);
  });

  it.each([
    ['an unknown scope', 'c1', { scope: 'world' }, /scope must be one of: connection, all/],
    ['a scope given twice', 'c1', { scope: ['all', 'all'] }, /scope must be given once/],
    ['a non-numeric to', 'c1', { to: 'now' }, /to must be a whole number/],
    ['a connection scope without a connection', undefined, {}, /x-connection-id/],
  ])('answers 400 for %s', async (_name, connectionId, query, message) => {
    const { controller } = setup();
    expect(() => controller.summary(connectionId, query)).toThrow(BadRequestException);
    expect(() => controller.summary(connectionId, query)).toThrow(message);
  });

  it('answers 400 when the service refuses the window', async () => {
    const { service, controller } = setup();
    service.summary.mockRejectedValueOnce(new OutcomeParamsError('from must not be after to'));
    await expect(controller.summary('c1', { from: '9', to: '5' })).rejects.toThrow(
      BadRequestException,
    );
  });
});
