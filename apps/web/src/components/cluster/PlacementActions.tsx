import { useState } from 'react';
import {
  PLACEMENT_PING_TIMEOUT_MS,
  PLACEMENT_PROPOSAL_ENDED,
  PLACEMENT_PROPOSAL_TTL_MS,
  autoBudgetOf,
  placementLatencyLimitMs,
  placementRollbackRefusal,
  placementVerdictOf,
} from '@betterdb/shared';
import type {
  PlacementAction,
  PlacementActionView,
  PlacementActionState,
  PlacementBlocker,
  PlacementMaintenanceWindow,
  PlacementMode,
  PlacementSettings,
  PlacementVerdict,
  PlacementWorseNode,
} from '@betterdb/shared';
import { useCanMutate } from '../../hooks/useCanMutate';
import {
  placementPlanOf,
  usePlacementActions,
  usePlacementNodes,
  usePlacementPause,
  usePlacementRollbackPreview,
} from '../../hooks/usePlacement';
import { formatBytes } from '../../lib/utils';
import type { RebalancePlan } from '../../types/anomaly';
import type { DiscoveredNode } from '../../types/cluster';
import { describeMove, describeWarning } from '../anomalies/RebalanceSuggestion';
import { refusalOf } from '../anomalies/placement-refusal';
import {
  PLACEMENT_INCONCLUSIVE,
  clockTime,
  formatRatio,
  slotRangeLabels,
} from '../anomalies/anomaly-display';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { DAY_NAMES } from './placement-policy-form';

const CANCELLABLE: readonly PlacementActionState[] = ['approved', 'running', 'aborted_pending'];

const STATE_LABELS: Partial<Record<PlacementActionState, string>> = {
  approved: 'Approved, waiting for the safety checks',
  running: 'Running',
  verifying: 'Verifying',
  rolling_back: 'Rolling back',
  aborted_pending: 'Stopping',
};

const REFUSED: Record<string, string> = {
  plan_changed: 'The proposal changed since it was shown. Review the new one.',
  not_proposed: 'This proposal is no longer open.',
  not_running: 'This move is not running any more.',
  foreign_job: 'Another slot migration runs on the hot shard, so BetterDB does not cancel it.',
  ...PLACEMENT_PROPOSAL_ENDED,
  ranges_moved: 'Some of its slots moved again since, so moving them back would undo later moves.',
  too_old: 'It ended more than 24 hours ago.',
  state: 'It was rolled back already, or it is not a move that can be rolled back.',
};

function refusal(err: unknown): string {
  return refusalOf(err, REFUSED).message;
}

function sourceAddr(plan: RebalancePlan): string {
  return plan.projection.find((row) => row.role === 'source')?.nodeAddr ?? plan.sourceShardId;
}

function summary(plan: RebalancePlan, action?: PlacementAction): string {
  const targets = plan.moves.map((move) => move.targetAddr).join(', ');
  if (action?.kind !== 'rollback') return `Move slots from ${sourceAddr(plan)} to ${targets}.`;
  return plan.moves.length === 0
    ? `No slots were moved back to ${sourceAddr(plan)}.`
    : `Move slots back to ${sourceAddr(plan)} from ${targets}.`;
}

function addressOf(nodeId: string, plan: RebalancePlan, nodes: DiscoveredNode[] | null): string {
  return (
    plan.projection.find((row) => row.shardId === nodeId)?.nodeAddr ??
    nodes?.find((node) => node.id === nodeId)?.address ??
    nodeId
  );
}

const cores = (usecPerSecond: number) => Number((usecPerSecond / 1_000_000).toFixed(2));

function worseText(worse: PlacementWorseNode, address: string): string {
  switch (worse.rule) {
    case 'node_cpu_limit':
      return `${address}: ${cores(worse.value)} of a core, over the ${cores(worse.limit)} limit.`;
    case 'trigger_ratio':
      return `${address}: ${formatRatio(worse.value)} the median, over the ${formatRatio(worse.limit)} trigger.`;
    case 'ping':
      return worse.failed
        ? `${address}: did not answer PING.`
        : `${address}: PING ${Math.round(worse.value)} ms, over ${worse.limit} ms.`;
  }
}

function WorseNodes({
  connectionId,
  plan,
  worse,
}: {
  connectionId: string;
  plan: RebalancePlan;
  worse: PlacementWorseNode[];
}) {
  const { nodes } = usePlacementNodes(connectionId);
  return (
    <ul aria-label="What got worse" className="list-disc pl-5 text-muted-foreground">
      {worse.map((row) => (
        <li key={`${row.nodeId} ${row.rule}`}>
          {worseText(row, addressOf(row.nodeId, plan, nodes))}
        </li>
      ))}
    </ul>
  );
}

const percentOf = (share: number) => `${(share * 100).toFixed(share < 0.1 ? 1 : 0)}%`;

function StaleClients({
  verdict,
  plan,
  connectionId,
}: {
  verdict: PlacementVerdict;
  plan: RebalancePlan;
  connectionId: string;
}) {
  const rows = verdict.redirects?.filter((row) => row.sustained) ?? [];
  const { nodes } = usePlacementNodes(connectionId);
  if (rows.length === 0) return null;
  return (
    <ul
      aria-label="Clients that did not follow the move"
      className="list-disc pl-5 text-muted-foreground"
    >
      {rows.map((row) => (
        <li key={row.nodeId}>
          {`Clients kept sending ${Math.round(row.movedPerSecond)} requests/s to ${addressOf(row.nodeId, plan, nodes)} for slots it gave up (${percentOf(row.shareOfRequests)} of its requests) through the window. Their slot maps are stale, so each of those requests takes an extra round trip and part of the load stays on the old owner. Check that the clients or the proxy refresh their cluster topology on MOVED.`}
        </li>
      ))}
    </ul>
  );
}

const verifyWindowText = (verdict: PlacementVerdict) =>
  !verdict.windowMinutes ? '' : ` Measured over ${verdict.windowMinutes} minutes.`;

const measuredText = (verdict: PlacementVerdict) =>
  `from ${formatRatio(verdict.nodeRatioBefore)} to ${formatRatio(verdict.measuredNodeRatio ?? 0)} the median (projected ${formatRatio(verdict.projectedNodeRatio)}).${verifyWindowText(verdict)}`;

const WORSE_ENDS: Partial<Record<PlacementActionState, string>> = {
  rolled_back: 'Made things worse: rolled back.',
  rollback_failed: 'Made things worse: the rollback failed.',
  rollback_blocked: 'Made things worse: the rollback was blocked.',
};

const ROLLBACK_ENDS: Partial<Record<PlacementActionState, string>> = {
  rolled_back: 'Every slot is back on its source.',
  rollback_failed: 'The rollback failed.',
  rollback_blocked: 'The rollback was blocked.',
};

const REQUESTED_ROLLBACK: Partial<Record<PlacementActionState, string>> = {
  rolled_back: 'rolled back on request',
  rollback_failed: 'the rollback on request failed',
  rollback_blocked: 'the rollback on request was blocked',
};

function requestedRollback(rollback: PlacementAction | undefined): string {
  if (!rollback) return 'a rollback was requested';
  return REQUESTED_ROLLBACK[rollback.state] ?? 'rolling back on request';
}

const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;

function outcome(action: PlacementAction, rollback?: PlacementAction): string {
  const withMessage = (text: string) => (action.message ? `${text} ${action.message}` : text);
  if (action.kind === 'rollback') {
    return withMessage(ROLLBACK_ENDS[action.state] ?? `${action.state}.`);
  }
  const worseEnd = WORSE_ENDS[action.state];
  if (worseEnd) return action.state === 'rolled_back' ? worseEnd : withMessage(worseEnd);
  const verdict = placementVerdictOf(action);
  if (!verdict) return `${action.state}.`;
  const requested = requestedRollback(rollback);
  switch (verdict.verdict) {
    case 'pass':
      return `Helped as projected: ${measuredText(verdict)}${action.rolledBackBy ? ` ${sentence(requested)}` : ''}`;
    case 'ineffective': {
      const text = measuredText(verdict);
      return `Didn't help as projected: ${action.rolledBackBy ? requested : 'not rolled back'}. ${text.charAt(0).toUpperCase()}${text.slice(1)}`;
    }
    case 'inconclusive':
      return `${PLACEMENT_INCONCLUSIVE[verdict.reason ?? 'no_samples']}${verifyWindowText(verdict)}`;
    case 'worse':
      return `Made things worse: ${action.rolledBackBy ? requested : 'not rolled back'}.`;
  }
}

function canRollBack(
  action: PlacementAction,
  rollback: PlacementAction | undefined,
  now: number,
): boolean {
  return placementRollbackRefusal(action, rollback?.state ?? null, now) === null;
}

function projected(action: PlacementAction, plan: RebalancePlan): string | null {
  const source = plan.projection.find((row) => row.role === 'source');
  const after = (action.loadProjected as { projectedRatio?: number } | null)?.projectedRatio;
  if (!source || typeof after !== 'number') return null;
  return `From ${formatRatio(source.before.ratio)} to ${formatRatio(after)} the median.`;
}

const expiry = (action: PlacementAction) =>
  `Expires at ${clockTime(action.createdAt + PLACEMENT_PROPOSAL_TTL_MS)}.`;

function runLine(action: PlacementAction): string {
  const label = `${STATE_LABELS[action.state] ?? action.state}.`;
  if (action.approvedAt === null) return label;
  const by = action.approvedBy?.email ? ` by ${action.approvedBy.email}` : '';
  return `${label} Approved${by} at ${clockTime(action.approvedAt)}.`;
}

function windowText(window: PlacementMaintenanceWindow): string {
  const days = window.days.map((day) => DAY_NAMES[day] ?? String(day)).join(', ');
  return `${days} from ${window.start} UTC for ${window.durationMinutes} minutes`;
}

function latencyRule(abortLatencyMs: number): string {
  const rule = 'Waits or stops while a source or target node answers PING slower than';
  const limit = placementLatencyLimitMs({ abortLatencyMs });
  if (limit > PLACEMENT_PING_TIMEOUT_MS) {
    return `${rule} ${PLACEMENT_PING_TIMEOUT_MS} ms: abortLatencyMs is ${abortLatencyMs} ms, but a PING times out after ${PLACEMENT_PING_TIMEOUT_MS} ms.`;
  }
  if (limit > abortLatencyMs) {
    return `${rule} ${limit} ms: abortLatencyMs is ${abortLatencyMs} ms, but the limit is never under ${limit} ms.`;
  }
  return `${rule} ${limit} ms.`;
}

function budgetRules(moves: number, bytes: number): string[] {
  return [
    `At most ${moves} move${moves === 1 ? '' : 's'} an hour.`,
    `At most ${formatBytes(bytes)} moved an hour.`,
  ];
}

function policyRules(settings: PlacementSettings): string[] {
  return [
    `Aims to bring the hot shard under ${formatRatio(settings.resolveRatio)} the median.`,
    ...budgetRules(settings.maxMigrationsPerHour, settings.maxBytesPerHour),
    latencyRule(settings.abortLatencyMs),
    settings.maintenanceWindows.length === 0
      ? 'No maintenance windows.'
      : `Maintenance windows: ${settings.maintenanceWindows.map(windowText).join('; ')}. Outside them an approval still runs, with a warning.`,
  ];
}

export function autoRules(settings: PlacementSettings): string[] {
  const budget = autoBudgetOf(settings);
  return [
    `Aims to bring the hot shard under ${formatRatio(settings.resolveRatio)} the median.`,
    ...budgetRules(budget.maxMigrationsPerHour, budget.maxBytesPerHour),
    latencyRule(settings.abortLatencyMs),
    settings.maintenanceWindows.length === 0
      ? 'Runs at any time: no maintenance windows set.'
      : `Runs only inside the maintenance windows: ${settings.maintenanceWindows.map(windowText).join('; ')}.`,
  ];
}

function unwatchedNodes(plan: RebalancePlan, nodes: DiscoveredNode[] | null): string[] | null {
  if (!nodes) return null;
  const shards = new Set([plan.sourceShardId, ...plan.moves.map((move) => move.targetShardId)]);
  const members = nodes.filter(
    (node) => shards.has(node.id) || (node.masterId !== undefined && shards.has(node.masterId)),
  );
  const unwatched = members.filter((node) => node.collected === false);
  const seen = new Set(members.map((node) => node.masterId ?? node.id));
  if ([...shards].some((shard) => !seen.has(shard))) return null;
  if (unwatched.length === 0 && members.some((node) => node.collected === undefined)) return null;
  return unwatched.map((node) => node.address);
}

function gateWarnings(action: PlacementActionView): PlacementBlocker[] {
  return action.gate?.warnings ?? [];
}

function waitsFor(action: PlacementActionView): string | null {
  const blockers = action.gate?.blockers ?? [];
  if (blockers.length === 0) return null;
  return `Waits for: ${blockers.map((blocker) => blocker.detail).join(' ')}`;
}

type Decision = 'approve' | 'reject';

const DECISION_COPY: Record<
  Decision,
  { title: string; description: string; confirm: string; sending: string }
> = {
  approve: {
    title: 'Approve this slot move?',
    description:
      'BetterDB starts these moves now if the safety checks still allow them. Otherwise the proposal stays open, unless its plan changed or another slot move took one of its nodes first. Slots that move stay on their target.',
    confirm: 'Approve',
    sending: 'Approving…',
  },
  reject: {
    title: 'Reject this slot move?',
    description:
      'Nothing moves. For 30 minutes, no plan is proposed that sends any of these slots to the same target.',
    confirm: 'Reject',
    sending: 'Rejecting…',
  },
};

function DecisionDialog({
  connectionId,
  action,
  plan,
  decision,
  settings,
  onConfirm,
  onClose,
}: {
  connectionId: string;
  action: PlacementActionView;
  plan: RebalancePlan;
  decision: Decision;
  settings: PlacementSettings;
  onConfirm: () => Promise<unknown>;
  onClose: () => void;
}) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const copy = DECISION_COPY[decision];
  const { nodes, loading } = usePlacementNodes(connectionId);
  const held = decision === 'approve' ? waitsFor(action) : null;
  const unwatched = unwatchedNodes(plan, nodes);
  const warnings = [
    ...plan.warnings.map((warning) => ({
      key: `${warning.code} ${warning.shardId}`,
      text: describeWarning(warning),
    })),
    ...gateWarnings(action).map((warning) => ({
      key: `${warning.kind} ${warning.scope} ${warning.nodeId ?? ''} ${warning.detail}`,
      text: warning.detail,
    })),
  ];
  const confirm = async () => {
    setSending(true);
    setError(null);
    try {
      await onConfirm();
      onClose();
    } catch (err) {
      setError(refusal(err));
    } finally {
      setSending(false);
    }
  };
  return (
    <Dialog open onOpenChange={(next) => !sending && !next && onClose()}>
      <DialogContent className="max-h-[90dvh] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{copy.title}</DialogTitle>
          <DialogDescription>{copy.description}</DialogDescription>
        </DialogHeader>
        <section
          aria-label="Slot move details"
          className="min-h-0 space-y-3 overflow-y-auto pr-1 text-sm"
        >
          <p>{`From the hot shard at ${sourceAddr(plan)}:`}</p>
          <ul aria-label="Moves" className="list-disc pl-5">
            {plan.moves.map((move) => (
              <li key={move.targetShardId}>{describeMove(move)}</li>
            ))}
          </ul>
          {projected(action, plan) && <p>{projected(action, plan)}</p>}
          {held && <p className="text-yellow-600 dark:text-yellow-500">{held}</p>}
          <div className="space-y-1">
            <p className="font-medium">Warnings</p>
            {warnings.length === 0 ? (
              <p className="text-muted-foreground">No warnings.</p>
            ) : (
              <ul
                aria-label="Warnings"
                className="list-disc pl-5 text-yellow-600 dark:text-yellow-500"
              >
                {warnings.map((warning) => (
                  <li key={warning.key}>{warning.text}</li>
                ))}
              </ul>
            )}
          </div>
          <div className="space-y-1">
            <p className="font-medium">Nodes the monitor does not connect to</p>
            {loading ? (
              <p className="text-muted-foreground">Reading the nodes of these shards…</p>
            ) : unwatched === null ? (
              <p className="text-muted-foreground">
                Could not tell which nodes of these shards the monitor connects to.
              </p>
            ) : unwatched.length === 0 ? (
              <p className="text-muted-foreground">
                The monitor connects to every node of these shards.
              </p>
            ) : (
              <ul aria-label="Unwatched nodes" className="list-disc pl-5 font-mono">
                {unwatched.map((address) => (
                  <li key={address}>{address}</li>
                ))}
              </ul>
            )}
          </div>
          <div className="space-y-1">
            <p className="font-medium">Policy rules</p>
            <ul aria-label="Policy rules" className="list-disc pl-5 text-muted-foreground">
              {policyRules(settings).map((rule) => (
                <li key={rule}>{rule}</li>
              ))}
            </ul>
          </div>
          <p className="text-muted-foreground">{expiry(action)}</p>
        </section>
        <div className="space-y-3">
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" disabled={sending} onClick={onClose}>
              Keep it open
            </Button>
            <Button
              variant={decision === 'reject' ? 'destructive' : 'default'}
              disabled={sending || held !== null}
              onClick={confirm}
            >
              {sending ? copy.sending : copy.confirm}
            </Button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function describeMoveBack(move: RebalancePlan['moves'][number], plan: RebalancePlan): string {
  const single = move.slotCount === 1;
  return `Move slot${single ? '' : 's'} ${slotRangeLabels(move.ranges).join(', ')} from ${move.targetAddr} back to ${sourceAddr(plan)}.`;
}

function RollbackDialog({
  connectionId,
  action,
  plan,
  onConfirm,
  onClose,
}: {
  connectionId: string;
  action: PlacementAction;
  plan: RebalancePlan;
  onConfirm: () => Promise<unknown>;
  onClose: () => void;
}) {
  const preview = usePlacementRollbackPreview(connectionId, action.id);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = async () => {
    setSending(true);
    setError(null);
    try {
      await onConfirm();
      onClose();
    } catch (err) {
      setError(refusal(err));
    } finally {
      setSending(false);
    }
  };
  return (
    <Dialog open onOpenChange={(next) => !sending && !next && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Roll back this slot move?</DialogTitle>
          <DialogDescription>
            {`BetterDB moves these slots back to ${sourceAddr(plan)}. The rollback skips the hourly budget and the cooldown; the other safety checks still apply.`}
          </DialogDescription>
        </DialogHeader>
        {preview.plan ? (
          <ul aria-label="Moves" className="list-disc pl-5 text-sm">
            {preview.plan.moves.map((move) => (
              <li key={move.targetShardId}>{describeMoveBack(move, plan)}</li>
            ))}
          </ul>
        ) : (
          !preview.error && (
            <p className="text-sm text-muted-foreground">Reading what moves back…</p>
          )
        )}
        {(error ?? (preview.error && refusal(preview.error))) && (
          <p role="alert" className="text-sm text-destructive">
            {error ?? refusal(preview.error)}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={sending} onClick={onClose}>
            Keep the slots where they are
          </Button>
          <Button variant="destructive" disabled={sending || !preview.plan} onClick={confirm}>
            {sending ? 'Rolling back…' : 'Roll back'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CancelDialog({
  plan,
  onConfirm,
  onClose,
}: {
  plan: RebalancePlan;
  onConfirm: () => Promise<unknown>;
  onClose: () => void;
}) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = async () => {
    setSending(true);
    setError(null);
    try {
      await onConfirm();
      onClose();
    } catch (err) {
      setError(refusal(err));
    } finally {
      setSending(false);
    }
  };
  return (
    <Dialog open onOpenChange={(next) => !sending && !next && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Cancel this slot move?</DialogTitle>
          <DialogDescription>
            {`BetterDB stops the slot migrations of this move on ${sourceAddr(plan)}. Slots already moved stay on their target.`}
          </DialogDescription>
        </DialogHeader>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={sending} onClick={onClose}>
            Keep it running
          </Button>
          <Button variant="destructive" disabled={sending} onClick={confirm}>
            {sending ? 'Cancelling…' : 'Cancel the move'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function PauseControl({
  connectionId,
  pausedAt,
  canPause = true,
}: {
  connectionId: string;
  pausedAt: number | null;
  canPause?: boolean;
}) {
  const canMutate = useCanMutate();
  const { pause, resume, pending, error } = usePlacementPause(connectionId);
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        {pausedAt !== null && <p>{`Paused since ${clockTime(pausedAt)}.`}</p>}
        {canMutate &&
          (pausedAt === null ? (
            canPause && (
              <Button
                size="sm"
                variant="outline"
                disabled={pending}
                onClick={() => pause().catch(() => undefined)}
              >
                Pause slot moves
              </Button>
            )
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() => resume().catch(() => undefined)}
            >
              Resume
            </Button>
          ))}
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {refusal(error)}
        </p>
      )}
    </div>
  );
}

type Open =
  | { kind: Decision; action: PlacementActionView; plan: RebalancePlan }
  | { kind: 'cancel' | 'rollback'; action: PlacementAction; plan: RebalancePlan };

export function PlacementActions({
  connectionId,
  pausedAt,
  settings,
  mode,
  storedMode = mode,
}: {
  connectionId: string;
  pausedAt: number | null;
  settings: PlacementSettings;
  mode: PlacementMode;
  storedMode?: PlacementMode;
}) {
  const approving = mode === 'approve';
  const pausable = storedMode === 'approve' || storedMode === 'auto';
  const canMutate = useCanMutate();
  const { actions, finished, error, approve, reject, cancel, rollBack } =
    usePlacementActions(connectionId);
  const [open, setOpen] = useState<Open | null>(null);
  const withPlans = (actions ?? []).flatMap((action) => {
    const plan = placementPlanOf(action);
    return plan ? [{ action, plan }] : [];
  });
  const proposed = withPlans.filter(({ action }) => action.state === 'proposed');
  const runs = withPlans.filter(({ action }) => action.state !== 'proposed');
  const shown =
    open && (open.kind === 'approve' || open.kind === 'reject')
      ? { ...open, ...withPlans.find(({ action }) => action.id === open.action.id) }
      : null;
  const now = Date.now();
  const known = new Map(
    [...(actions ?? []), ...(finished ?? [])].map((action) => [action.id, action]),
  );
  const rollbackOf = (action: PlacementAction) =>
    action.rolledBackBy === null ? undefined : known.get(action.rolledBackBy);
  const ended = (finished ?? []).flatMap((action) => {
    const plan = placementPlanOf(action);
    return plan ? [{ action, plan }] : [];
  });
  return (
    <div className="space-y-3">
      <PauseControl connectionId={connectionId} pausedAt={pausedAt} canPause={approving || pausable} />
      {approving && !canMutate && (
        <p className="text-muted-foreground">
          Only an admin can approve, reject, cancel, roll back or pause slot moves.
        </p>
      )}
      {!approving ? null : actions === null ? (
        <p className="text-muted-foreground">
          {error ? 'Could not read the proposed slot moves.' : 'Reading the proposed slot moves…'}
        </p>
      ) : proposed.length === 0 ? (
        <p className="text-muted-foreground">No slot move is proposed.</p>
      ) : (
        <ul aria-label="Proposed slot moves" className="space-y-3">
          {proposed.map(({ action, plan }) => (
            <li key={action.id} className="space-y-1">
              <p>{summary(plan)}</p>
              {projected(action, plan) && (
                <p className="text-muted-foreground">{projected(action, plan)}</p>
              )}
              <p className="text-muted-foreground">{expiry(action)}</p>
              {waitsFor(action) && (
                <p className="text-yellow-600 dark:text-yellow-500">{waitsFor(action)}</p>
              )}
              {canMutate && (
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    disabled={waitsFor(action) !== null}
                    onClick={() => setOpen({ kind: 'approve', action, plan })}
                  >
                    Approve
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setOpen({ kind: 'reject', action, plan })}
                  >
                    Reject
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {runs.length > 0 && (
        <ul aria-label="Running slot moves" className="space-y-3">
          {runs.map(({ action, plan }) => (
            <li key={action.id} className="space-y-1">
              <p>{summary(plan, action)}</p>
              <p className="text-muted-foreground">{runLine(action)}</p>
              {canMutate && CANCELLABLE.includes(action.state) && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setOpen({ kind: 'cancel', action, plan })}
                >
                  Cancel
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {ended.length > 0 && (
        <ul aria-label="Finished slot moves" className="space-y-3">
          {ended.map(({ action, plan }) => {
            const worse =
              action.kind === 'rollback' ? [] : (placementVerdictOf(action)?.worse ?? []);
            return (
              <li key={action.id} className="space-y-1">
                <p>{summary(plan, action)}</p>
                <p className="text-muted-foreground">{outcome(action, rollbackOf(action))}</p>
                {worse.length > 0 && (
                  <WorseNodes connectionId={connectionId} plan={plan} worse={worse} />
                )}
                {(() => {
                  const verdict = placementVerdictOf(action);
                  return verdict ? (
                    <StaleClients verdict={verdict} plan={plan} connectionId={connectionId} />
                  ) : null;
                })()}
                {canMutate &&
                  mode !== 'observe' &&
                  canRollBack(action, rollbackOf(action), now) && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setOpen({ kind: 'rollback', action, plan })}
                    >
                      {action.rolledBackBy === null ? 'Roll back' : 'Roll back again'}
                    </Button>
                  )}
              </li>
            );
          })}
        </ul>
      )}
      {shown && (
        <DecisionDialog
          key={`${shown.kind} ${shown.action.id}`}
          connectionId={connectionId}
          action={shown.action}
          plan={shown.plan}
          decision={shown.kind}
          settings={settings}
          onConfirm={() => (shown.kind === 'approve' ? approve : reject)(shown.action)}
          onClose={() => setOpen(null)}
        />
      )}
      {open?.kind === 'rollback' && (
        <RollbackDialog
          key={`rollback ${open.action.id}`}
          connectionId={connectionId}
          action={open.action}
          plan={open.plan}
          onConfirm={() => rollBack(open.action)}
          onClose={() => setOpen(null)}
        />
      )}
      {open?.kind === 'cancel' && (
        <CancelDialog
          key={`cancel ${open.action.id}`}
          plan={open.plan}
          onConfirm={() => cancel(open.action)}
          onClose={() => setOpen(null)}
        />
      )}
    </div>
  );
}
