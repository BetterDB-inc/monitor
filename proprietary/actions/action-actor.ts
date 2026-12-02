import type { ActionApprover } from '@betterdb/shared';
import type { ActivityActor } from '@app/activity/activity.service';
import { placementActor } from '../placement/placement-actor';

export const SYSTEM_ACTIONS_ACTOR: ActivityActor = {
  userId: 'system:actions',
  email: 'actions',
  via: 'system',
  tokenId: null,
};

export const actionActor = placementActor;

export interface ActionRequest {
  actor: ActivityActor;
  ip: string;
  recorded?: () => void;
}

export function approverOf(actor: ActivityActor): ActionApprover {
  return {
    source: actor.via === 'system' ? 'system' : 'ui',
    userId: actor.userId,
    email: actor.email,
    via: actor.via,
    tokenId: actor.tokenId,
  };
}
