import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { ApiError } from '../../api/client';
import { metricsApi } from '../../api/metrics';
import { useCanMutate } from '../../hooks/useCanMutate';
import { usePolling } from '../../hooks/usePolling';
import type {
  RebalanceExecutionBlocker,
  RebalanceJobState,
  RebalanceRun,
  RebalanceRunJob,
  RebalanceRunState,
} from '../../types/anomaly';
import {
  PLACEMENT_INCONCLUSIVE,
  REBALANCE_BLOCKED,
  clockTime,
  formatRatio,
  runsPollMs,
  slotRangeLabels,
  shortShardId,
} from './anomaly-display';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible';

const RUN_STATE: Record<RebalanceRunState, string> = {
  running: 'Running',
  rolling_back: 'Rolling back',
  succeeded: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
  unknown: 'Unknown',
};

const ROLLBACK_BADGE: Record<NonNullable<RebalanceRun['rollback']>, string> = {
  running: 'Rolling back',
  done: 'Rolled back',
  failed: 'Rollback failed',
  blocked: 'Rollback blocked',
};

const badgeOf = (run: RebalanceRun) =>
  run.rollback ? ROLLBACK_BADGE[run.rollback] : RUN_STATE[run.state];

const JOB_STATE: Record<RebalanceJobState, string> = {
  planned: 'waiting for the step before it to finish',
  starting: 'starting',
  running: 'running',
  succeeded: 'moved',
  failed: 'failed',
  cancelled: 'cancelled',
  unknown: 'no longer listed; the outcome is not known',
};

function describeJob(job: RebalanceRunJob): string {
  const ranges = slotRangeLabels(job.ranges).join(', ');
  const phase = job.state === 'running' && job.phase ? ` (${job.phase})` : '';
  const message = job.message ? `: ${job.message}` : '';
  return `Slots ${ranges} to ${job.targetAddr}: ${JOB_STATE[job.state]}${phase}${message}.`;
}

const SEE_ACTIONS = '. The placement actions say why, and whether it can be tried again.';

const ROLLBACK_TEXT: Record<NonNullable<RebalanceRun['rollback']>, string> = {
  running: 'moving the slots back.',
  done: 'rolled back.',
  failed: `the rollback failed${SEE_ACTIONS}`,
  blocked: `the rollback was blocked${SEE_ACTIONS}`,
};

function describeRollback(run: RebalanceRun): string | null {
  if (!run.rollback) return null;
  const text = ROLLBACK_TEXT[run.rollback];
  return run.verdict === 'worse'
    ? `Made things worse; ${text}`
    : `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

function describeOutcome(run: RebalanceRun): string | null {
  const rollback = describeRollback(run);
  if (rollback) return rollback;
  if (run.state !== 'succeeded') return null;
  if (run.verdict === 'worse') {
    return run.rollbackRequested
      ? 'Made things worse; a rollback was requested.'
      : 'Made things worse; kept because automatic rollback is off.';
  }
  if (run.verdict === 'inconclusive') {
    return PLACEMENT_INCONCLUSIVE[run.verdictReason ?? 'no_samples'];
  }
  if (run.outcomeUnavailable) return 'The load after the move could not be measured.';
  if (!run.outcome) return 'Measuring the load now that the slots have moved.';
  const ratios =
    `projected ${formatRatio(run.outcome.projectedRatio)} the median for the hot shard; ` +
    `measured ${formatRatio(run.outcome.actualRatio)}.`;
  return run.verdict === 'ineffective'
    ? `Didn't help as projected: ${ratios}`
    : `${ratios.charAt(0).toUpperCase()}${ratios.slice(1)}`;
}

function cancelRefusal(err: unknown): string {
  if (err instanceof ApiError) {
    const payload = (err.payload ?? {}) as {
      message?: string;
      blockedBy?: RebalanceExecutionBlocker;
      reason?: string;
      jobName?: string;
    };
    if (err.status === 409 && payload.reason === 'rolling_back' && payload.message) {
      return payload.message;
    }
    if (err.status === 409 && payload.reason === 'foreign_job') {
      return `Migration ${payload.jobName ?? 'that is listed'} on this shard was not started by BetterDB, so BetterDB did not cancel anything.`;
    }
    if (err.status === 409) return 'The migration is no longer running.';
    return (
      (payload.blockedBy && REBALANCE_BLOCKED[payload.blockedBy]) || payload.message || err.message
    );
  }
  return err instanceof Error ? err.message : String(err);
}

function CancelRun({ run, connectionId }: { run: RebalanceRun; connectionId: string | undefined }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancel = async () => {
    setSending(true);
    setError(null);
    try {
      await metricsApi.cancelRebalance(run.sourceShardId);
      setOpen(false);
    } catch (err) {
      setError(cancelRefusal(err));
    } finally {
      setSending(false);
      await queryClient.invalidateQueries({ queryKey: ['slot-rebalance-runs', connectionId] });
    }
  };
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        onClick={() => {
          setError(null);
          setOpen(true);
        }}
      >
        Cancel
      </Button>
      <Dialog open={open} onOpenChange={(next) => !sending && setOpen(next)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Cancel the migration?</DialogTitle>
            <DialogDescription>
              BetterDB sends CLUSTER CANCELSLOTMIGRATIONS to {run.sourceAddr}. It stops every slot
              migration on that shard, not only this one.
            </DialogDescription>
          </DialogHeader>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" disabled={sending} onClick={() => setOpen(false)}>
              Keep it running
            </Button>
            <Button variant="destructive" disabled={sending} onClick={cancel}>
              {sending ? 'Cancelling…' : 'Cancel the migration'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

const HISTORY_POLL_MS = 30_000;
const OUTCOMES_SLOT_MOVES = '/outcomes?range=7d&kind=slot_move';

function HistoryEntry({ run }: { run: RebalanceRun }) {
  // As on the live card, so a run that did not succeed, or is still being measured, shows no ratio.
  const outcome = describeOutcome(run);
  const ended =
    run.endedAt === undefined ? '' : `, ended ${new Date(run.endedAt).toLocaleString()}`;
  return (
    <li className="space-y-1 rounded-md border p-3">
      <p className="flex items-center gap-2 font-medium">
        Shard {shortShardId(run.sourceShardId)} at {run.sourceAddr}
        <Badge variant="secondary">{badgeOf(run)}</Badge>
      </p>
      {/* Each target with its slots and how its job ended, which the Outcomes page does not list. */}
      <ul className="list-disc pl-5">
        {run.jobs.map((job) => (
          <li key={job.targetShardId}>{describeJob(job)}</li>
        ))}
      </ul>
      <p className="text-muted-foreground">
        Started by {run.startedBy.email ?? 'an admin'} at {new Date(run.startedAt).toLocaleString()}
        {ended}.
      </p>
      {outcome && <p>{outcome}</p>}
    </li>
  );
}

function HistoryList({ connectionId }: { connectionId: string }) {
  const { data: runs, error } = usePolling<RebalanceRun[]>({
    fetcher: () => metricsApi.getRebalanceRunHistory(),
    interval: HISTORY_POLL_MS,
    queryKey: ['slot-rebalance-history', connectionId],
  });
  if (!runs) {
    return error ? (
      <p role="alert" className="text-destructive">
        Could not read the slot rebalance history.
      </p>
    ) : (
      <p className="text-muted-foreground">Loading…</p>
    );
  }
  return (
    <>
      {error && (
        <p role="alert" className="text-destructive">
          Could not refresh the slot rebalance history. The last list read is shown.
        </p>
      )}
      {runs.length === 0 ? (
        <p className="text-muted-foreground">No slot rebalance was started in the last 7 days.</p>
      ) : (
        <ul className="space-y-2">
          {runs.map((run) => (
            <HistoryEntry key={`${run.sourceShardId} ${run.startedAt}`} run={run} />
          ))}
        </ul>
      )}
      <p className="text-muted-foreground">
        Every slot move of the last 90 days, with its verdict, is on the{' '}
        <Link to={OUTCOMES_SLOT_MOVES} className="underline">
          Outcomes page
        </Link>
        .
      </p>
    </>
  );
}

// The list is mounted only while open, so a page that never opens it reads no history.
function RebalanceHistory({ connectionId }: { connectionId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="space-y-2 text-sm">
      <CollapsibleTrigger asChild>
        <Button size="sm" variant="ghost">
          {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
          Slot rebalance history (7 days)
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <HistoryList connectionId={connectionId} />
      </CollapsibleContent>
    </Collapsible>
  );
}

interface Props {
  connectionId: string | undefined;
  /** Offer the stored history of the connection, which only a cluster has. */
  showHistory?: boolean;
}

export function RebalanceRuns({ connectionId, showHistory = false }: Props) {
  const canMutate = useCanMutate();
  const { data: runs, error } = usePolling<RebalanceRun[]>({
    fetcher: () => metricsApi.getRebalanceRuns(),
    interval: (data) => runsPollMs(data ?? []),
    enabled: !!connectionId,
    queryKey: ['slot-rebalance-runs', connectionId],
  });
  if (!connectionId) return null;
  // Kept apart from the live runs, so a failed read of them leaves the history readable.
  const history = showHistory ? (
    <RebalanceHistory key={connectionId} connectionId={connectionId} />
  ) : null;
  if (!runs) return history;
  return (
    <>
      {error && runs.length > 0 && (
        <p role="alert" className="text-sm text-destructive">
          Could not refresh the slot rebalance runs. The last state read is shown.
        </p>
      )}
      {runs.map((run) => {
        const title = `Slot rebalance from shard ${shortShardId(run.sourceShardId)} at ${run.sourceAddr}`;
        const outcome = describeOutcome(run);
        return (
          <Card key={`${run.sourceShardId} ${run.startedAt}`} role="region" aria-label={title}>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                {title}
                <Badge
                  variant={
                    run.state === 'running' || run.state === 'rolling_back' ? 'default' : 'secondary'
                  }
                >
                  {badgeOf(run)}
                </Badge>
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 text-sm">
              <p className="text-muted-foreground">
                Started from BetterDB by {run.startedBy.email ?? 'an admin'} at{' '}
                {clockTime(run.startedAt)}.
              </p>
              <ul className="list-disc pl-5">
                {run.jobs.map((job) => (
                  <li key={job.targetShardId}>{describeJob(job)}</li>
                ))}
              </ul>
              {outcome && <p>{outcome}</p>}
              {run.state === 'running' && canMutate && (
                <CancelRun run={run} connectionId={connectionId} />
              )}
            </CardContent>
          </Card>
        );
      })}
      {history}
    </>
  );
}
