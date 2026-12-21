import type {
  Action,
  BgsaveRetryPayload,
  NativeActionKind,
  NodeForgetPayload,
  PrimaryDemotePayload,
  SlotStateResetPayload,
  OutcomeActionKind,
  OutcomeRecord,
  OutcomeVerdict,
} from '@betterdb/shared';
import { actionNodeMayHaveChanged, BGSAVE_STILL_SAVING } from '@betterdb/shared';
import { outcomeId } from '../outcome-source';

const KINDS: Record<NativeActionKind, OutcomeActionKind> = {
  config_set: 'config_change',
  migration_cancel: 'migration_cancel',
  node_forget: 'node_forget',
  config_tune: 'config_change',
  slot_state_reset: 'slot_state_reset',
  primary_demote: 'primary_demote',
  bgsave_retry: 'bgsave_retry',
  operator_config: 'config_change',
};

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

function succeededDetail(action: Action): string {
  if (action.kind === 'migration_cancel') return 'The stuck migration stopped.';
  if (action.kind === 'node_forget') {
    const sent = (action.result?.nodes ?? []).filter((node) => node.status === 'done').length;
    const ghost = (action.payload as NodeForgetPayload).ghostId.slice(0, 8);
    // A run finished after a restart was found in place, without its own check after sending.
    if (action.result?.verified !== true) {
      return `The run was finished after an interruption: the nodes read then no longer listed ${ghost}, but the run's own check of every node did not run.`;
    }
    if (sent === 0) return `Every node had already forgotten ${ghost}; nothing was changed.`;
    return `Forgot ${ghost} on ${plural(sent, 'node')}; no node listed it right after.`;
  }
  if (action.kind === 'slot_state_reset') {
    const replica = (action.payload as SlotStateResetPayload).replicaAddress;
    return action.result?.verified === true
      ? `Cleared the stale slot flags on ${replica}; none were left right after.`
      : `The run was finished after an interruption: ${replica} no longer flags the slots, but the run's own check did not run.`;
  }
  if (action.kind === 'primary_demote') {
    const { address, ownerAddress } = action.payload as PrimaryDemotePayload;
    if (action.result?.verified !== true) {
      return `The run did not confirm that ${address} follows ${ownerAddress}: it was finished after an interruption, or the node did not show as a replica within a minute.`;
    }
    const syncing = (action.result?.nodes ?? []).some((node) =>
      node.message?.includes('still syncing'),
    );
    return `Made ${address} a replica of ${ownerAddress}; ${syncing ? 'it was still syncing a minute later' : 'it was in sync right after'}.`;
  }
  if (action.kind === 'bgsave_retry') {
    const { address, since, primaryAddress } = action.payload as BgsaveRetryPayload;
    if (action.result?.verified !== true) {
      return `The run was finished after an interruption: a snapshot on ${address} succeeded since, but the run's own check did not see it end.`;
    }
    if (primaryAddress) {
      return `A snapshot on ${address} succeeded, so it no longer stops on the writes of ${primaryAddress}.`;
    }
    const refused = Math.max(0, Math.round(((action.endedAt ?? since) - since) / 60_000));
    return `A snapshot on ${address} succeeded and writes are accepted again, about ${refused} minute${refused === 1 ? '' : 's'} after BetterDB first read the failed snapshot.`;
  }
  if (action.kind === 'operator_config' && action.result?.operatorPatch) {
    return 'The Valkey resource was patched; every node runs the value and the drift is gone.';
  }
  const nodes = action.result?.nodes ?? [];
  // A run found in place after a restart can hold a node that was sent the command but whose
  // answer was never stored: it counts as set.
  const changed = nodes.filter(actionNodeMayHaveChanged).length;
  if (changed > 0) return `Set on ${plural(changed, 'node')}; values now match.`;
  if (nodes.length > 0 && nodes.every((node) => node.status === 'skipped')) {
    return 'Every node already had the value; nothing was changed.';
  }
  return 'Values now match.';
}

// A forget counts as improved when BetterDB sent it to a node and the run itself read every
// node afterwards. A run found in place after a restart, or one where every node had already
// forgotten the id, is not measured.
function verdictOfSucceeded(action: Action): OutcomeVerdict {
  // Cleared flags are improved when the run read the replica again and found none left; a
  // demoted primary when the run read it again as a replica of the owner; a retried snapshot
  // when the run read it succeed.
  if (
    action.kind === 'slot_state_reset' ||
    action.kind === 'primary_demote' ||
    action.kind === 'bgsave_retry'
  ) {
    return action.result?.verified === true ? 'improved' : 'not_measured';
  }
  if (action.kind !== 'node_forget') return 'not_measured';
  const sent = (action.result?.nodes ?? []).some((node) => node.status === 'done');
  return sent && action.result?.verified === true ? 'improved' : 'not_measured';
}

function judged(action: Action): { verdict: OutcomeVerdict; detail: string } {
  if (action.revertedBy !== null) return { verdict: 'reverted', detail: 'Reverted.' };
  switch (action.state) {
    case 'succeeded':
      return { verdict: verdictOfSucceeded(action), detail: succeededDetail(action) };
    case 'failed':
      // A retried snapshot the run left running: not seen to end, so neither failed nor fixed.
      if (
        action.kind === 'bgsave_retry' &&
        (action.result?.nodes ?? []).some((node) => node.message?.startsWith(BGSAVE_STILL_SAVING))
      ) {
        const { address } = action.payload as BgsaveRetryPayload;
        return {
          verdict: 'not_measured',
          detail: `BGSAVE started a snapshot on ${address} that was still running when the run stopped watching after 2 minutes, so how it ended is not part of this record.`,
        };
      }
      return { verdict: 'failed', detail: action.message || 'The action failed.' };
    default:
      return { verdict: 'pending', detail: action.message || 'In progress.' };
  }
}

// A revert is not a record of its own: it changes the verdict of the action it undid.
export function actionOutcomeOf(action: Action): OutcomeRecord | null {
  if (action.startedAt === null || action.revertOf !== null) return null;
  const { verdict, detail } = judged(action);
  return {
    id: outcomeId('action', action.id),
    source: 'action',
    sourceId: action.id,
    connectionId: action.connectionId,
    kind: KINDS[action.kind],
    title: action.title,
    detail,
    trigger: 'approved',
    actor: action.approvedBy
      ? {
          userId: action.approvedBy.userId,
          email: action.approvedBy.email,
          via: action.approvedBy.via,
        }
      : null,
    startedAt: action.startedAt,
    endedAt: action.endedAt,
    verifiedAt: action.state === 'succeeded' ? action.endedAt : null,
    verdict,
    metric: null,
    revertedBySourceId: verdict === 'reverted' ? action.revertedBy : null,
    link: `/actions?id=${encodeURIComponent(action.id)}`,
  };
}
