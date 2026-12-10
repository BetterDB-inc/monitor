import type { WorkspaceConfig } from '@app/auth/workspace-config';
import type { RequestWithActor } from '@app/auth/guards/actor.guard';
import type { ActivityActor } from '@app/activity/activity.service';
import type { PlacementAction, PlacementModeChangedData } from '@betterdb/shared';

export const SYSTEM_PLACEMENT_ACTOR: ActivityActor = {
  userId: 'system:placement',
  email: 'placement-autopilot',
  via: 'system',
  tokenId: null,
};

export const SYSTEM_APPROVER: NonNullable<PlacementAction['approvedBy']> = {
  source: 'system',
  userId: SYSTEM_PLACEMENT_ACTOR.userId,
  email: SYSTEM_PLACEMENT_ACTOR.email,
  via: SYSTEM_PLACEMENT_ACTOR.via,
  tokenId: SYSTEM_PLACEMENT_ACTOR.tokenId,
};

export const SYSTEM_MODE_CHANGE_ACTOR: PlacementModeChangedData['actor'] = {
  via: SYSTEM_PLACEMENT_ACTOR.via,
  userId: SYSTEM_PLACEMENT_ACTOR.userId,
  email: null,
};

export const ANONYMOUS_PLACEMENT_ACTOR: ActivityActor = {
  userId: 'anonymous',
  email: 'anonymous',
  via: 'anonymous',
  tokenId: null,
};

export function placementActor(
  request: Pick<RequestWithActor, 'actor'>,
  workspace: Pick<WorkspaceConfig, 'enabled'> | undefined,
): ActivityActor {
  if (workspace?.enabled === false || !request.actor) return ANONYMOUS_PLACEMENT_ACTOR;
  const { userId, email, via, tokenId } = request.actor;
  return { userId, email, via, tokenId };
}
