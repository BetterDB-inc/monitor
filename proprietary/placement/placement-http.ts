import {
  BadGatewayException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  type HttpException,
} from '@nestjs/common';
import { PLACEMENT_PROPOSAL_ENDED, type PlacementProposalEndedReason } from '@betterdb/shared';
import type { RebalanceRunResult } from '../anomaly-detection/slot-rebalance-run';
import type {
  PlacementActionCancelResult,
  PlacementActionMissing,
  PlacementRejectResult,
  PlacementRollbackResult,
} from './placement-runner';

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
    case 'changed':
      return {
        reason: result.reason,
        rebalance: result.rebalance,
        ...(options.proposal && result.reason in PLACEMENT_PROPOSAL_ENDED
          ? { message: PLACEMENT_PROPOSAL_ENDED[result.reason as PlacementProposalEndedReason] }
          : {}),
      };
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
      return { reason: 'not_proposed', state: result.state };
    case 'not_running':
      return { reason: 'not_running' };
    case 'foreign_job':
      return { reason: 'foreign_job', jobName: result.jobName };
    case 'cannot_roll_back':
      return { reason: result.reason };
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
