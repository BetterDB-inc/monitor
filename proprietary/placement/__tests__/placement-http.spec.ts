import {
  BadGatewayException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { PLACEMENT_HTTP_STATUS, placementRefusal } from '../placement-http';

describe('placementRefusal', () => {
  it('names the missing action in a 404', () => {
    const error = placementRefusal(
      { status: 'not_found' },
      { missing: 'No placement action p1 on this cluster' },
    );
    expect(error).toBeInstanceOf(NotFoundException);
    expect(error.getResponse()).toMatchObject({
      statusCode: 404,
      message: 'No placement action p1 on this cluster',
    });
  });

  it('says why a proposal ended only for a proposal', () => {
    const result = { status: 'changed' as const, reason: 'no_plan' as const };
    expect(placementRefusal(result, { proposal: true }).getResponse()).toEqual({
      reason: 'no_plan',
      rebalance: undefined,
      message: expect.stringContaining('so this proposal ended'),
    });
    expect(placementRefusal(result).getResponse()).toEqual({
      reason: 'no_plan',
      rebalance: undefined,
    });
  });

  it('asks to finish the open action before a new rebalance', () => {
    const error = placementRefusal({ status: 'open_action', actionId: 'p1', state: 'proposed' });
    expect(error).toBeInstanceOf(ConflictException);
    expect(error.getResponse()).toEqual({
      reason: 'open_action',
      actionId: 'p1',
      state: 'proposed',
      message:
        'Placement action p1 is already proposed for this shard. Approve, reject or cancel it first.',
    });
  });

  it('says why a proposal ended before it started', () => {
    const ended = { status: 'not_proposed' as const, state: 'expired' as const };
    expect(placementRefusal({ ...ended, message: 'Ended.' }).getResponse()).toEqual({
      reason: 'not_proposed',
      state: 'expired',
      message: 'Ended.',
    });
    expect(placementRefusal(ended).getResponse()).toEqual({
      reason: 'not_proposed',
      state: 'expired',
    });
  });

  it.each([
    [{ status: 'blocked' as const, blockedBy: 'gate' as const }, ForbiddenException, 403],
    [{ status: 'refused' as const, message: 'no' }, BadGatewayException, 502],
    [{ status: 'not_running' as const }, ConflictException, 409],
    [{ status: 'foreign_job' as const, jobName: 'j' }, ConflictException, 409],
    [{ status: 'not_proposed' as const, state: 'expired' as const }, ConflictException, 409],
  ])('answers %o with the status the activity log records', (result, Exception, code) => {
    const error = placementRefusal(result);
    expect(error).toBeInstanceOf(Exception);
    expect(error.getStatus()).toBe(code);
    expect(PLACEMENT_HTTP_STATUS[result.status]).toBe(code);
  });
});
