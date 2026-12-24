import { Fragment, useState } from 'react';
import { Link } from 'react-router-dom';
import { configRevertNodes, type ActionView, type InboxItem } from '@betterdb/shared';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useActionHistory, useActionIgnores, useActionMutations } from '../../../hooks/useActions';
import { formatTimeAgo } from '../../../lib/formatters';
import { NodeResults } from './ActionCard';
import { BlockerList, StateBadge } from './ActionBadges';
import { APPLIES_LABEL, operatorPayloadOf } from './operator-config-text';
import { errorMessage, nodeCounts, refusalBlockers } from './action-text';

const KIND_FILTERS: Array<{ value: string; label: string }> = [
  { value: 'all', label: 'All kinds' },
  { value: 'slot_move', label: 'Slot move' },
  { value: 'migration_cancel', label: 'Cancel a stuck slot migration' },
  { value: 'config_set', label: 'Apply a recommended config change' },
  { value: 'config_tune', label: 'Raise a limit a detector names' },
  { value: 'node_forget', label: 'Forget a ghost node' },
  { value: 'slot_state_reset', label: 'Clear stale slot flags on a replica' },
  { value: 'primary_demote', label: 'Demote an empty primary' },
  { value: 'bgsave_retry', label: 'Retry a failed snapshot' },
  { value: 'operator_config', label: 'Fix drift the Valkey operator reports' },
  { value: 'cache_threshold_adjust', label: 'Cache threshold' },
  { value: 'cache_tool_ttl_adjust', label: 'Cache tool TTL' },
  { value: 'cache_invalidate', label: 'Cache invalidation' },
  { value: 'scale_out', label: 'Scaling recommendation: add shards' },
  { value: 'scale_in', label: 'Scaling recommendation: remove a shard' },
];

interface HistoryTableProps {
  connectionId: string;
  canMutate: boolean;
  highlightId: string | null;
}

function byOf(item: InboxItem): string {
  if (item.action?.startedBy === 'auto') return 'Approved by Auto';
  const approver = item.action?.approvedBy;
  if (approver) return approver.email ?? approver.userId;
  return item.action?.proposedBy ?? '—';
}

// What reverting an operator_config action runs: it has no per-node target to list.
function OperatorRevert({ action }: { action: ActionView }) {
  const payload = operatorPayloadOf(action);
  if (!payload) return null;
  if (payload.mode === 'revert_node') {
    const before = action.result?.nodes.find((node) => node.status === 'done')?.before;
    return (
      <div className="space-y-1 text-sm" data-testid="revert-operator">
        <p>
          Sets <code>{payload.directive}</code> back to{' '}
          {before != null ? <code>{before}</code> : 'the value it had before'} on{' '}
          {payload.drift[0]?.pod} ({payload.nodes[0]?.address}) only.
        </p>
        <p>The operator will report the drift again.</p>
      </div>
    );
  }
  const back = payload.previous ?? payload.expected;
  return (
    <div className="space-y-1 text-sm" data-testid="revert-operator">
      <p>
        Patches spec.extraConfig of Valkey {payload.namespace}/{payload.name} so{' '}
        <code>
          {payload.directive} {back}
        </code>{' '}
        is set.{' '}
        {payload.previous === null
          ? "The line was new, so it is set to the operator's expected value; the line stays, since removing it would restart the pods."
          : 'That is the value the line had before.'}
      </p>
      <p>
        The operator then sets it on every node: {payload.nodes.length} node
        {payload.nodes.length === 1 ? '' : 's'}.
      </p>
      <p>
        It runs only while spec.extraConfig is still exactly what the patch left; if it has changed
        since, the revert expires without patching.
      </p>
      <p className="font-medium">{APPLIES_LABEL[payload.applies]}</p>
      {payload.reconciledBy && (
        <p className="text-yellow-600">
          {payload.reconciledBy} manages this resource and may put the patch back.
        </p>
      )}
    </div>
  );
}

function RevertDialog({
  action,
  connectionId,
  onClose,
}: {
  action: ActionView;
  connectionId: string;
  onClose: () => void;
}) {
  const { revert } = useActionMutations(connectionId);
  const [error, setError] = useState<unknown>(null);
  const operator = action.kind === 'operator_config';
  const restore = operator ? [] : configRevertNodes(action);
  const onConfirm = async () => {
    setError(null);
    try {
      await revert.mutateAsync({ id: action.id });
      onClose();
    } catch (err) {
      setError(err);
    }
  };
  const refused = refusalBlockers(error);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Revert this action?</DialogTitle>
          <DialogDescription>
            {operator ? 'This is what the revert runs:' : 'These values will be set back:'}
          </DialogDescription>
        </DialogHeader>
        {operator ? (
          <OperatorRevert action={action} />
        ) : (
          <ul className="text-sm font-mono space-y-1" data-testid="revert-list">
            {restore.map((node) => (
              <li key={node.nodeId}>
                {node.after === null
                  ? `${node.address}: back to ${node.before}, if it was changed`
                  : `${node.address}: ${node.after} → ${node.before}`}
              </li>
            ))}
          </ul>
        )}
        {refused && <BlockerList blockers={refused} />}
        {error !== null && !refused && (
          <p className="text-sm text-destructive">{errorMessage(error)}</p>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={onConfirm} disabled={revert.isPending}>
            Revert
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function StopProposing({ action, connectionId }: { action: ActionView; connectionId: string }) {
  const { ignore } = useActionMutations(connectionId);
  const [error, setError] = useState<unknown>(null);
  const onClick = async () => {
    setError(null);
    try {
      await ignore.mutateAsync({ id: action.id });
    } catch (err) {
      setError(err);
    }
  };
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        disabled={ignore.isPending}
        onClick={(event) => {
          event.stopPropagation();
          void onClick();
        }}
      >
        Stop proposing this
      </Button>
      {error !== null && <p className="text-xs text-destructive">{errorMessage(error)}</p>}
    </>
  );
}

export function HistoryTable({ connectionId, canMutate, highlightId }: HistoryTableProps) {
  const [kind, setKind] = useState('all');
  const { data: ignores = [] } = useActionIgnores(connectionId);
  const [expanded, setExpanded] = useState<string | null>(() =>
    highlightId ? `action:${highlightId}` : null,
  );
  const [reverting, setReverting] = useState<ActionView | null>(null);
  const kinds = kind === 'all' ? [] : [kind];
  const { data, error, isPending, fetchNextPage, hasNextPage, isFetchingNextPage } =
    useActionHistory(connectionId, kinds);
  const items = data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <div className="space-y-4">
      <label className="flex items-center gap-2 text-sm">
        Kind
        <select
          className="border rounded px-2 py-1 bg-background"
          value={kind}
          onChange={(event) => setKind(event.target.value)}
          aria-label="Filter by kind"
        >
          {KIND_FILTERS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
      {isPending ? (
        <Skeleton className="h-32 w-full" />
      ) : error ? (
        <p className="text-sm text-destructive">{errorMessage(error)}</p>
      ) : items.length === 0 ? (
        <p className="text-sm text-muted-foreground">No decided changes yet.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>When</TableHead>
              <TableHead>Kind</TableHead>
              <TableHead>Title</TableHead>
              <TableHead>Result</TableHead>
              <TableHead>By</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map((item) => {
              const action = item.action;
              const open = expanded === item.id;
              return (
                <Fragment key={item.id}>
                  <TableRow
                    id={action ? `action-${action.id}` : `inbox-${item.id}`}
                    className="cursor-pointer"
                    onClick={() => setExpanded(open ? null : item.id)}
                  >
                    <TableCell>{formatTimeAgo(item.createdAt)}</TableCell>
                    <TableCell>{item.kindLabel}</TableCell>
                    <TableCell>{item.title}</TableCell>
                    <TableCell>
                      <div className="flex flex-col gap-1">
                        <StateBadge state={item.state} />
                        {action && nodeCounts(action.result) && (
                          <span className="text-xs text-muted-foreground">
                            {nodeCounts(action.result)}
                          </span>
                        )}
                      </div>
                    </TableCell>
                    <TableCell>{byOf(item)}</TableCell>
                    <TableCell>
                      {action?.revertible && canMutate && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={(event) => {
                            event.stopPropagation();
                            setReverting(action);
                          }}
                        >
                          Revert
                        </Button>
                      )}
                      {action &&
                        canMutate &&
                        action.revertedBy !== null &&
                        action.ignoreKey !== null &&
                        !ignores.some(
                          (each) => each.kind === action.kind && each.key === action.ignoreKey,
                        ) && <StopProposing action={action} connectionId={connectionId} />}
                      {!action && (
                        <Link
                          to={item.link}
                          className="text-sm text-primary underline"
                          onClick={(event) => event.stopPropagation()}
                        >
                          Review
                        </Link>
                      )}
                    </TableCell>
                  </TableRow>
                  {open && (
                    <TableRow>
                      <TableCell colSpan={6}>
                        <div className="space-y-2 text-sm" data-testid="history-detail">
                          {action ? (
                            <>
                              {action.message && <p>{action.message}</p>}
                              <NodeResults nodes={action.result?.nodes ?? []} />
                              {(action.result?.warnings ?? []).map((warning) => (
                                <p key={warning} className="text-yellow-600">
                                  {warning}
                                </p>
                              ))}
                              {action.gateDecisions.map((decision, index) => (
                                <div key={index}>
                                  <p className="text-xs text-muted-foreground">
                                    Checked {formatTimeAgo(decision.checkedAt)}:{' '}
                                    {decision.allowed ? 'allowed' : 'blocked'}
                                  </p>
                                  <BlockerList blockers={decision.blockers} />
                                </div>
                              ))}
                            </>
                          ) : (
                            item.reason && <p>{item.reason}</p>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  )}
                </Fragment>
              );
            })}
          </TableBody>
        </Table>
      )}
      {hasNextPage && (
        <Button variant="outline" onClick={() => fetchNextPage()} disabled={isFetchingNextPage}>
          Load more
        </Button>
      )}
      {reverting && (
        <RevertDialog
          action={reverting}
          connectionId={connectionId}
          onClose={() => setReverting(null)}
        />
      )}
    </div>
  );
}
