import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
} from '@nestjs/common';
import type { Action, ActionBlocker, ActionIgnoreView, ActionState } from '@betterdb/shared';
import { Feature } from '@proprietary/licenses';

export type ActionRefusal =
  | { status: 'not_found' }
  | { status: 'not_proposed'; state: ActionState }
  | { status: 'blocked'; blockedBy: string; blockers: ActionBlocker[]; revert?: Action }
  | { status: 'stale'; message: string }
  | { status: 'cannot_revert'; why: string }
  | { status: 'bad_mode'; message: string }
  | { status: 'mode_unavailable'; blockedBy: string; detail: string }
  | { status: 'not_ignorable'; message: string };

export type ActionApproveResult = { status: 'approved'; action: Action } | ActionRefusal;
export type ActionRejectResult = { status: 'rejected'; action: Action } | ActionRefusal;
export type ActionIgnoreResult = { status: 'ignored'; ignore: ActionIgnoreView } | ActionRefusal;
export type ActionRevertResult =
  | { status: 'reverting'; original: Action; revert: Action }
  | ActionRefusal;

export const ACTION_HTTP_STATUS: Record<ActionRefusal['status'] | 'ok', number> = {
  ok: 200,
  not_found: 404,
  not_proposed: 409,
  blocked: 403,
  stale: 409,
  cannot_revert: 409,
  bad_mode: 400,
  mode_unavailable: 409,
  not_ignorable: 400,
};

// A mode the licence does not include is refused with 402, as for slot moves.
export function actionRefusalStatus(result: ActionRefusal): number {
  return result.status === 'mode_unavailable' && result.blockedBy === 'tier'
    ? HttpStatus.PAYMENT_REQUIRED
    : ACTION_HTTP_STATUS[result.status];
}

export function actionRefusal(result: ActionRefusal, id?: string): HttpException {
  switch (result.status) {
    case 'not_found':
      return new NotFoundException(`No action ${id ?? ''} on this connection`.replace('  ', ' '));
    case 'not_proposed':
      return new ConflictException({ reason: 'not_proposed', state: result.state });
    case 'blocked':
      return new ForbiddenException({
        blockedBy: result.blockedBy,
        blockers: result.blockers,
        ...(result.revert ? { revert: result.revert } : {}),
      });
    case 'stale':
      return new ConflictException({ reason: 'stale', message: result.message });
    case 'cannot_revert':
      return new ConflictException({ reason: 'cannot_revert', why: result.why });
    case 'bad_mode':
      return new BadRequestException(result.message);
    case 'mode_unavailable':
      if (result.blockedBy === 'tier') {
        return new HttpException(
          {
            statusCode: HttpStatus.PAYMENT_REQUIRED,
            message: result.detail,
            blockedBy: result.blockedBy,
            detail: result.detail,
            feature: Feature.ACTIONS_AUTO,
            requiredTier: 'Enterprise',
            upgradeUrl: 'https://betterdb.com/pricing',
          },
          HttpStatus.PAYMENT_REQUIRED,
        );
      }
      return new ConflictException({ blockedBy: result.blockedBy, detail: result.detail });
    case 'not_ignorable':
      return new BadRequestException(result.message);
  }
}
