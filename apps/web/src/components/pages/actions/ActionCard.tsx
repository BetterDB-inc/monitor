import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { ActionKindStatus, ActionNodeResult, ActionView, InboxItem } from '@betterdb/shared';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useActionMutations, useActionView } from '../../../hooks/useActions';
import { formatTimeAgo } from '../../../lib/formatters';
import { BlockerList, StateBadge } from './ActionBadges';
import { errorMessage, nodeCountOf, refusalBlockers } from './action-text';
import { useConnection } from '../../../hooks/useConnection';
import { OperatorConfigDetails } from './OperatorConfigDetails';
import { commandsWithValue, operatorPayloadOf } from './operator-config-text';

export const RECOMMEND_MODE_NOTE =
  'This kind is in Recommend mode. Change it in Settings to run actions.';
export const OBSERVE_MODE_NOTE =
  'This kind is in Observe mode. Change it in Settings to run actions.';
export const READ_ONLY_NOTE = 'Only an admin can approve or reject actions.';
export const PERSIST_LABEL = 'Also run CONFIG REWRITE.';
export const PERSIST_NOTE =
  "This writes the node's whole running configuration to its config file, not only this change. It fails when the node has no config file or the file is read-only. Where an operator or a Helm chart owns the configuration, change it there instead; a restart will otherwise undo this.";

// Config kinds set every node and can write the config file.
const isConfigKind = (kind: ActionView['kind']) => kind === 'config_set' || kind === 'config_tune';

// A drift fix or a revert sets each node from the value recorded for it, so it goes on past a
// node that no longer holds that value.
function perNodeRun(action: Pick<ActionView, 'kind' | 'payload'>): boolean {
  if (!isConfigKind(action.kind)) return false;
  const payload = action.payload as { source?: string; targets?: unknown };
  return payload.source === 'drift' || payload.targets !== undefined;
}

// `value`: the value picked for an operator patch, shown in place of the placeholder.
export function CommandBlock({
  action,
  value,
}: {
  action: Pick<ActionView, 'commands'>;
  value?: string | null;
}) {
  const commands = commandsWithValue(action.commands, value);
  if (commands.length === 0) {
    return <p className="text-sm text-muted-foreground">No command needs to be sent.</p>;
  }
  return (
    <pre
      className="text-xs font-mono bg-muted rounded p-2 overflow-x-auto"
      data-testid="action-commands"
    >
      {commands.map((command) => `${command.address}  ${command.command}`).join('\n')}
    </pre>
  );
}

export function NodeResults({ nodes }: { nodes: ActionNodeResult[] }) {
  if (nodes.length === 0) return null;
  return (
    <ul className="text-sm space-y-1" data-testid="action-node-results">
      {nodes.map((node) => (
        <li key={node.nodeId}>
          <span className="font-mono">{node.address}</span>: {node.status.replace('_', ' ')}
          {node.before !== null || node.after !== null
            ? ` (${node.before ?? '?'} → ${node.after ?? '?'})`
            : ''}
          {node.message ? ` — ${node.message}` : ''}
        </li>
      ))}
    </ul>
  );
}

interface ActionCardProps {
  item: InboxItem & { action: ActionView };
  connectionId: string;
  kind: ActionKindStatus | undefined;
  canMutate: boolean;
  highlighted?: boolean;
}

export function ActionCard({ item, connectionId, kind, canMutate, highlighted }: ActionCardProps) {
  const listed = item.action;
  const open =
    listed.state === 'proposed' || listed.state === 'approved' || listed.state === 'running';
  const { data: fresh } = useActionView(connectionId, listed.id, {
    enabled: open,
    poll: listed.state === 'proposed' ? 'slow' : 'fast',
  });
  const action = fresh ?? listed;
  const { approve, reject } = useActionMutations(connectionId);
  const [persist, setPersist] = useState(false);
  const operator = operatorPayloadOf(action);
  const [value, setValue] = useState<string | null>(operator?.value ?? null);
  const [patchAnyway, setPatchAnyway] = useState(false);
  const { connections } = useConnection();
  // An operator owns valkey.conf on a managed connection: BetterDB never rewrites it there.
  const managed = connections.some((each) => each.id === connectionId && !!each.managedBy);
  const [confirming, setConfirming] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const [ignore, setIgnore] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const gate = action.gate;
  const effective = kind?.effectiveMode;
  // A revert runs whatever the kind's mode is, so the mode never holds its Approve button.
  const modeNote =
    action.revertOf !== null
      ? null
      : effective === 'observe'
        ? OBSERVE_MODE_NOTE
        : effective === 'recommend'
          ? RECOMMEND_MODE_NOTE
          : null;
  const disabledReason = !canMutate
    ? READ_ONLY_NOTE
    : modeNote
      ? modeNote
      : gate && !gate.allowed
        ? `Waits for: ${gate.blockers[0]?.detail ?? 'a safety check'}`
        : null;
  // A proposal of a kind in Auto starts without an approval; say when, or what holds it.
  const autoNote =
    action.state !== 'proposed' || action.revertOf !== null || effective !== 'auto'
      ? null
      : kind?.autoPaceHold
        ? `Auto holds this: ${kind.autoPaceHold}`
        : gate && !gate.allowed
          ? 'Auto starts this once the checks below clear.'
          : 'Auto starts this on its next check.';
  const refused = refusalBlockers(error);
  const nodes = nodeCountOf(action);
  // The value an add_to_cr patch sets: picked at approval when the drifted nodes differ.
  const patchValue = operator?.mode === 'add_to_cr' ? value : null;
  // The value the commands show: the one picked here until approval, then the one approved.
  const shownValue =
    operator?.mode === 'add_to_cr' ? (action.state === 'proposed' ? value : operator.value) : null;
  // A rollback undoes BetterDB's own patch, so a deployment tool does not hold it.
  const rollback = action.revertOf !== null || operator?.rollbackFrom !== undefined;
  const patchesAnyway = action.revertOf === null ? patchAnyway : !!operator?.patchAnyway;
  const pickInDialog =
    operator?.mode === 'add_to_cr' && action.revertOf === null && canMutate ? setValue : undefined;
  // A revert made before the connection was managed may carry persist; it is not written now.
  const rewrites =
    !managed &&
    (action.revertOf === null ? persist : !!(action.payload as { persist?: boolean }).persist);

  const onApprove = async () => {
    setError(null);
    try {
      await approve.mutateAsync({
        id: action.id,
        ...(isConfigKind(action.kind) && action.revertOf === null && !managed ? { persist } : {}),
        ...(operator && action.revertOf === null && operator.mode === 'add_to_cr'
          ? { ...(value !== null ? { value } : {}), patchAnyway }
          : {}),
      });
      setConfirming(false);
    } catch (err) {
      setConfirming(false);
      setError(err);
    }
  };

  const onReject = async () => {
    setError(null);
    try {
      await reject.mutateAsync({
        id: action.id,
        reason: reason.trim() || undefined,
        ...(ignore && rejecting && action.state === 'proposed' && action.ignoreKey
          ? { ignore: true }
          : {}),
      });
      setRejecting(false);
    } catch (err) {
      setError(err);
    }
  };

  return (
    <Card id={`action-${action.id}`} className={highlighted ? 'ring-2 ring-primary' : undefined}>
      <CardContent className="space-y-3 pt-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-xs text-muted-foreground">
              {item.kindLabel} · waiting {formatTimeAgo(action.createdAt)}
            </p>
            <h3 className="font-medium">{action.title}</h3>
          </div>
          <StateBadge state={action.state} />
        </div>
        <p className="text-sm">{action.reason}</p>
        <CommandBlock action={action} value={shownValue} />
        {autoNote && (
          <p className="text-sm text-muted-foreground" data-testid="action-auto-note">
            {autoNote}
          </p>
        )}
        {operator && (
          <OperatorConfigDetails
            payload={operator}
            value={action.state === 'proposed' ? value : operator.value}
            onValue={action.state === 'proposed' ? setValue : undefined}
            patchAnyway={patchAnyway}
            onPatchAnyway={
              action.state === 'proposed' && action.revertOf === null ? setPatchAnyway : undefined
            }
            disabled={!canMutate}
          />
        )}
        {gate && action.state === 'proposed' && (
          <BlockerList blockers={gate.blockers} warnings={gate.warnings} />
        )}
        {refused && (
          <div className="rounded border border-destructive/50 p-2" data-testid="action-refused">
            <p className="text-sm font-medium">The approval was refused:</p>
            <BlockerList blockers={refused} />
          </div>
        )}
        {error !== null && !refused && (
          <p className="text-sm text-destructive">{errorMessage(error)}</p>
        )}
        {(action.state === 'approved' || action.state === 'running') && (
          <div className="space-y-1">
            <p className="text-sm font-medium">
              {action.state === 'approved' ? 'Waiting to run' : 'Running'}
            </p>
            {action.startedBy === 'auto' && (
              <p className="text-sm text-muted-foreground">Approved by Auto</p>
            )}
            {action.state === 'approved' && gate && gate.blockers.length > 0 && (
              <div data-testid="action-held">
                <p className="text-sm text-muted-foreground">
                  {action.startedBy === 'auto'
                    ? 'It runs once this clears, and ends Blocked if it has not 10 minutes after Auto approved it:'
                    : 'It runs once this clears, and ends Blocked if it has not 10 minutes after the approval:'}
                </p>
                <BlockerList blockers={gate.blockers} warnings={gate.warnings} />
              </div>
            )}
            <NodeResults nodes={action.result?.nodes ?? []} />
            {action.state === 'approved' && (
              <Button
                variant="outline"
                size="sm"
                onClick={onReject}
                disabled={!canMutate || reject.isPending}
              >
                Cancel this action
              </Button>
            )}
          </div>
        )}
        {action.state === 'proposed' && (
          <>
            {isConfigKind(action.kind) && action.revertOf === null && !managed && (
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={persist}
                  onChange={(event) => setPersist(event.target.checked)}
                  disabled={!canMutate}
                />
                <span>
                  {PERSIST_LABEL}
                  <span className="block text-xs text-muted-foreground">{PERSIST_NOTE}</span>
                </span>
              </label>
            )}
            {rejecting ? (
              <div className="space-y-2">
                <div className="flex gap-2 items-center">
                  <Input
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                    placeholder="Reason (optional)"
                    maxLength={500}
                    aria-label="Reason for rejecting"
                  />
                  <Button
                    variant="destructive"
                    size="sm"
                    onClick={onReject}
                    disabled={reject.isPending}
                  >
                    Confirm reject
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setRejecting(false);
                      setIgnore(false);
                    }}
                  >
                    Cancel
                  </Button>
                </div>
                {action.ignoreKey && (
                  <label className="flex items-start gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={ignore}
                      onChange={(event) => setIgnore(event.target.checked)}
                    />
                    <span>
                      Stop proposing this for <code>{action.ignoreLabel ?? action.ignoreKey}</code>{' '}
                      on this cluster
                    </span>
                  </label>
                )}
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <span title={disabledReason ?? undefined}>
                  <Button
                    size="sm"
                    onClick={() => setConfirming(true)}
                    disabled={disabledReason !== null || approve.isPending}
                  >
                    Approve
                  </Button>
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setRejecting(true)}
                  disabled={!canMutate}
                >
                  Reject
                </Button>
              </div>
            )}
            {disabledReason && <p className="text-xs text-muted-foreground">{disabledReason}</p>}
          </>
        )}
      </CardContent>
      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Run this action?</DialogTitle>
            <DialogDescription>
              {operator?.mode === 'add_to_cr'
                ? 'BetterDB patches spec.extraConfig of the Valkey resource once, with the edit below. The operator then sets the value on every node, and BetterDB checks that it took.'
                : operator
                  ? 'BetterDB sends this command to the one node, then reads the value back to check it took.'
                  : perNodeRun(action)
                    ? 'BetterDB sends these commands one node at a time. A node whose value changed since this was proposed, or that left the cluster, is left alone and the others still run; any other failure stops the run.'
                    : 'BetterDB sends these commands one node at a time and stops at the first failure.'}
            </DialogDescription>
          </DialogHeader>
          <CommandBlock action={action} value={shownValue} />
          {operator && (
            <OperatorConfigDetails
              payload={operator}
              value={operator.mode === 'add_to_cr' ? value : operator.value}
              onValue={pickInDialog}
            />
          )}
          {operator?.mode === 'add_to_cr' && operator.reconciledBy && (
            <p className="text-sm" data-testid="operator-config-anyway">
              {rollback
                ? `This undoes BetterDB's own patch, so it runs although ${operator.reconciledBy} manages the resource; ${operator.reconciledBy} may put the patch back.`
                : patchesAnyway
                  ? `Patch the resource anyway is ticked: BetterDB patches it although ${operator.reconciledBy} manages it, and ${operator.reconciledBy} may put the patch back. If it does and removes the line BetterDB added, the operator restarts every pod.`
                  : `Patch the resource anyway is not ticked, so BetterDB will not patch it. Copy the diff into the source ${operator.reconciledBy} applies instead, or tick the box on the card.`}
            </p>
          )}
          {isConfigKind(action.kind) && (
            <p className="text-sm">
              {rewrites
                ? action.revertOf === null
                  ? 'It will also run CONFIG REWRITE on each changed node.'
                  : 'It will also run CONFIG REWRITE on each node it sets back, and on a node it skips whose config file the undone change was, or may have been, written to.'
                : 'It will not write the config file.'}
            </p>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button
              onClick={onApprove}
              disabled={
                approve.isPending ||
                (operator?.mode === 'add_to_cr' && patchValue === null) ||
                // The server refuses it without the box ticked on the card.
                (operator?.mode === 'add_to_cr' &&
                  action.revertOf === null &&
                  !!operator.reconciledBy &&
                  !patchesAnyway)
              }
            >
              {operator?.mode === 'add_to_cr'
                ? `Patch the resource (reaches ${operator.nodes.length} nodes)`
                : `Run on ${nodes} node${nodes === 1 ? '' : 's'}`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}

export function SourceCard({ item }: { item: InboxItem }) {
  return (
    <Card id={`inbox-${item.id}`}>
      <CardContent className="space-y-2 pt-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-xs text-muted-foreground">
              {item.kindLabel} · waiting {formatTimeAgo(item.createdAt)}
            </p>
            <h3 className="font-medium">{item.title}</h3>
          </div>
          <StateBadge state={item.state} />
        </div>
        {item.reason && <p className="text-sm">{item.reason}</p>}
        <Link to={item.link} className="text-sm text-primary underline">
          Review
        </Link>
      </CardContent>
    </Card>
  );
}
