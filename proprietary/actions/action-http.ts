import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  type HttpException,
} from '@nestjs/common';
import type { Action, ActionBlocker, ActionIgnoreView, ActionState } from '@betterdb/shared';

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
      return new ConflictException({ blockedBy: result.blockedBy, detail: result.detail });
    case 'not_ignorable':
      return new BadRequestException(result.message);
  }
}
