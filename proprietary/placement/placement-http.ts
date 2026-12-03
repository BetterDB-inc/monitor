import {
  BadGatewayException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  type HttpException,
} from '@nestjs/common';
import type { RebalanceRunResult } from '../anomaly-detection/slot-rebalance-run';
import type {
  PlacementActionCancelResult,
  PlacementActionMissing,
  PlacementRejectResult,
  PlacementRollbackResult,
} from './placement-runner';
import { placementProposalEndedMessage } from './placement-steps';

type PlacementOutcome =
  | RebalanceRunResult
  | PlacementActionCancelResult
  | PlacementRejectResult
  | PlacementRollbackResult
  | PlacementActionMissing;

type PlacementRefusal = Exclude<
  PlacementOutcome,
  { status: 'started' } | { status: 'cancelling' } | { status: 'rejected' }
>;

export const PLACEMENT_HTTP_STATUS: Record<PlacementOutcome['status'], number> = {
  started: 200,
  cancelling: 200,
  rejected: 200,
  blocked: 403,
  not_found: 404,
  changed: 409,
  open_action: 409,
  not_proposed: 409,
  not_running: 409,
  foreign_job: 409,
  cannot_roll_back: 409,
  rolling_back: 409,
  refused: 502,
};

const EXCEPTION_OF: Record<number, new (body: string | object) => HttpException> = {
  403: ForbiddenException,
  404: NotFoundException,
  409: ConflictException,
  502: BadGatewayException,
};

function bodyOf(
  result: PlacementRefusal,
  options: { missing: string; proposal: boolean },
): string | object {
  switch (result.status) {
    case 'blocked':
      return {
        blockedBy: result.blockedBy,
        ...('blockers' in result && result.blockers ? { blockers: result.blockers } : {}),
      };
    case 'changed': {
      const message = options.proposal ? placementProposalEndedMessage(result.reason) : null;
      return {
        reason: result.reason,
        rebalance: result.rebalance,
        ...(message ? { message } : {}),
      };
    }
    case 'refused':
      return { message: result.message };
    case 'open_action':
      return {
        reason: 'open_action',
        actionId: result.actionId,
        state: result.state,
        message: `Placement action ${result.actionId} is already ${result.state} for this shard. Approve, reject or cancel it first.`,
      };
    case 'not_found':
      return options.missing;
    case 'not_proposed':
      return {
        reason: 'not_proposed',
        state: result.state,
        ...(result.message ? { message: result.message } : {}),
      };
    case 'not_running':
      return { reason: 'not_running' };
    case 'foreign_job':
      return { reason: 'foreign_job', jobName: result.jobName };
    case 'cannot_roll_back':
      return { reason: result.reason };
    case 'rolling_back':
      return {
        reason: 'rolling_back',
        rollbackActionId: result.rollbackActionId,
        message: `This move is being rolled back${result.rollbackActionId ? ` by placement action ${result.rollbackActionId}` : ''}, so nothing was cancelled. Cancel the rollback action itself to stop the rollback.`,
      };
  }
}

export function placementRefusal(
  result: PlacementRefusal,
  options: { missing?: string; proposal?: boolean } = {},
): HttpException {
  const Exception = EXCEPTION_OF[PLACEMENT_HTTP_STATUS[result.status]];
  return new Exception(
    bodyOf(result, {
      missing: options.missing ?? 'Not found',
      proposal: options.proposal ?? false,
    }),
  );
}
