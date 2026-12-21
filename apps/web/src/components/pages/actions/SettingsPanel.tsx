import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { ActionKind, ActionKindStatus, ActionMode } from '@betterdb/shared';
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
import { useActionIgnores, useActionMutations } from '../../../hooks/useActions';
import { formatDateTime } from '../../../lib/formatters';
import { errorMessage } from './action-text';
import { ManagedBySetting } from './ManagedByDialog';

const MODE_LABELS: Record<ActionMode, string> = {
  observe: 'Observe',
  recommend: 'Recommend',
  approve: 'Approve',
  auto: 'Auto',
};

// What a kind sends when Auto starts it. A kind not listed here falls back to its description.
const AUTO_SENDS: Partial<Record<ActionKind, string>> = {
  config_set:
    'CONFIG SET of the value the rest of the cluster agrees on, on each node that drifted. It does not write the config file.',
  migration_cancel: 'CLUSTER CANCELSLOTMIGRATIONS on the source node of a stuck slot migration.',
  node_forget: 'CLUSTER FORGET of a ghost node id, on every node that still lists it.',
  slot_state_reset:
    'CLUSTER SETSLOT <slot> STABLE to the primary of a replica that still flags slots after a move; the primary passes it on to its replicas.',
  primary_demote:
    'CLUSTER REPLICATE <owner> on a primary that owns no slots and holds no keys, in the shard of the primary that owns its slots.',
  bgsave_retry:
    'BGSAVE on a primary that refuses writes because its last snapshot failed, first on each replica of it whose snapshot failed too, no sooner than 2 minutes after the failure and then 5, 10, 20, 40 and 60 minutes after each try that failed.',
};

function autoRules(status: ActionKindStatus): string[] {
  return [
    'Auto approves an action only when every safety check an approval runs passes, and the checks run again right before the action starts. Between the commands of one action, only the kind’s own reads are repeated, such as each node’s value for a config change.',
    'Auto runs at most one action at a time on this cluster, and starts at most 6 in an hour. A proposal over that limit stays open and Auto starts it once the limit allows; an admin can approve it sooner.',
    'Two actions of this kind that Auto started and that end Failed, Blocked or with a node maybe sent within 24 hours set it back to Approve.',
    'Proposals already open when you turn it on are started too.',
    'Reverts always need an admin. A rejected proposal is held back for 7 days; after that the same problem can be proposed again, and Auto starts it.',
    ...(status.kind === 'config_set'
      ? [
          'A rejected config change is held back only while the same nodes differ. When another node drifts on that parameter, the new proposal includes the rejected nodes again, and Auto changes them.',
          'Stop proposing this keeps a parameter from being proposed on this cluster, and so from being started by Auto, until it is removed from the list on this tab.',
        ]
      : []),
    `Auto is tied to ${status.connectionAddress}, the address this connection points at now. Pointed elsewhere, the kind runs as Approve until an admin turns Auto on again.`,
  ];
}

function AutoDialog({
  status: live,
  saving,
  onClose,
  onConfirm,
}: {
  status: ActionKindStatus;
  saving: boolean;
  onClose: () => void;
  onConfirm: (confirm: { name: string; address: string }) => void;
}) {
  // The kinds refetch while the dialog is open. The name and address the admin reads are the
  // ones sent, so a connection pointed elsewhere meanwhile is refused instead of granted unseen.
  const [status] = useState(live);
  const [typed, setTyped] = useState('');
  const label = `Type ${status.connectionName} to confirm`;
  // Auto is already chosen when it is turned on again, for a new address.
  const renewing = status.mode === 'auto';
  return (
    <Dialog open onOpenChange={(next) => !saving && !next && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {renewing ? 'Turn on Auto again' : 'Turn on Auto'}: {status.label}
          </DialogTitle>
          <DialogDescription>
            Auto runs these actions on this connection without an approval. It sends:{' '}
            {AUTO_SENDS[status.kind] ?? status.description}
          </DialogDescription>
        </DialogHeader>
        <ul aria-label="Auto rules" className="list-disc pl-5 text-sm text-muted-foreground">
          {autoRules(status).map((rule) => (
            <li key={rule}>{rule}</li>
          ))}
        </ul>
        <label className="space-y-1 text-sm">
          <span>{label}</span>
          <Input
            aria-label={label}
            autoComplete="off"
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
          />
        </label>
        <DialogFooter>
          <Button variant="outline" disabled={saving} onClick={onClose}>
            {renewing ? 'Cancel' : 'Keep it off'}
          </Button>
          <Button
            disabled={saving || typed !== status.connectionName}
            onClick={() => onConfirm({ name: typed, address: status.connectionAddress })}
          >
            Turn on Auto
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function AutoState({ status, canMutate }: { status: ActionKindStatus; canMutate: boolean }) {
  const optIn = status.autoOptIn;
  if (status.mode === 'auto' && optIn) {
    return (
      <p className="text-sm text-muted-foreground">
        {`Auto turned on by ${optIn.email ?? 'an admin'} at ${formatDateTime(optIn.at)}, for ${optIn.host}:${optIn.port}.`}
      </p>
    );
  }
  const drop = status.autoDrop;
  if (status.mode === 'auto' || !drop) return null;
  return (
    <p
      className="text-sm text-yellow-600 dark:text-yellow-500"
      data-testid={`auto-drop-${status.kind}`}
    >
      {`Auto was set back to Approve at ${formatDateTime(drop.at)}: ${drop.detail}`}
      {canMutate &&
        status.selectableModes.includes('auto') &&
        ' Choose Auto again to turn it back on.'}
    </p>
  );
}

// Auto is stored but not in force because its opt-in is missing or was made for another
// address. Choosing it again renews the opt-in; the select cannot, since Auto is already picked.
function autoNeedsRenewal(status: ActionKindStatus): boolean {
  if (status.mode !== 'auto' || status.effectiveMode === 'auto') return false;
  const issues = status.support.issues;
  if (issues.some((issue) => issue.reason !== 'host_changed')) return false;
  return status.autoOptIn === null || issues.length > 0;
}

interface SettingsPanelProps {
  connectionId: string;
  kinds: ActionKindStatus[];
  canMutate: boolean;
}

function IgnoreList({
  connectionId,
  kind,
  canMutate,
}: {
  connectionId: string;
  kind: string;
  canMutate: boolean;
}) {
  const { data = [], error: loadError, refetch, isFetching } = useActionIgnores(connectionId);
  const { removeIgnore } = useActionMutations(connectionId);
  const [error, setError] = useState<unknown>(null);
  const ignores = data.filter((each) => each.kind === kind);
  if (loadError && ignores.length === 0) {
    return (
      <div className="flex items-center gap-2 text-sm" data-testid={`ignores-${kind}-error`}>
        <p className="text-destructive">
          Could not load the parameters not proposed on this cluster: {errorMessage(loadError)}
        </p>
        <Button variant="outline" size="sm" onClick={() => refetch()} disabled={isFetching}>
          Retry
        </Button>
      </div>
    );
  }
  if (ignores.length === 0) return null;
  const onRemove = async (key: string) => {
    setError(null);
    try {
      await removeIgnore.mutateAsync({ connectionId, kind, key });
    } catch (err) {
      setError(err);
    }
  };
  return (
    <div className="space-y-1" data-testid={`ignores-${kind}`}>
      <p className="text-sm font-medium">Not proposed on this cluster</p>
      <ul className="text-sm space-y-1">
        {ignores.map((ignore) => (
          <li key={ignore.key} className="flex items-center gap-2">
            <code>{ignore.label}</code>
            <Button
              variant="outline"
              size="sm"
              onClick={() => onRemove(ignore.key)}
              disabled={!canMutate || removeIgnore.isPending}
              aria-label={`Propose ${ignore.key} again`}
            >
              Remove
            </Button>
          </li>
        ))}
      </ul>
      {error !== null && <p className="text-sm text-destructive">{errorMessage(error)}</p>}
    </div>
  );
}

function KindRow({
  status,
  connectionId,
  canMutate,
}: {
  status: ActionKindStatus;
  connectionId: string;
  canMutate: boolean;
}) {
  const { setMode } = useActionMutations(connectionId);
  const [error, setError] = useState<unknown>(null);
  const [autoOpen, setAutoOpen] = useState(false);
  const placement = status.backedBy === 'placement';
  const options = status.selectableModes.includes(status.mode)
    ? status.selectableModes
    : [status.mode, ...status.selectableModes];

  const save = async (mode: ActionMode, confirm?: { name: string; address: string }) => {
    setError(null);
    try {
      await setMode.mutateAsync({
        connectionId,
        kind: status.kind,
        mode,
        confirm,
      });
    } catch (err) {
      setError(err);
    }
  };
  const onChange = (mode: ActionMode) => {
    if (mode === 'auto') setAutoOpen(true);
    else void save(mode);
  };

  return (
    <Card data-testid={`kind-${status.kind}`}>
      <CardContent className="space-y-2 pt-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 className="font-medium">{status.label}</h3>
            <p className="text-sm text-muted-foreground">{status.description}</p>
          </div>
          {placement ? (
            <div className="text-right text-sm">
              <p>{MODE_LABELS[status.mode]}</p>
              {status.settingsLink && (
                <Link to={status.settingsLink} className="text-primary underline">
                  Change on the Cluster page
                </Link>
              )}
            </div>
          ) : (
            <select
              className="border rounded px-2 py-1 bg-background text-sm"
              aria-label={`Mode for ${status.label}`}
              value={status.mode}
              disabled={!canMutate || setMode.isPending}
              onChange={(event) => onChange(event.target.value as ActionMode)}
            >
              {options.map((mode) => (
                <option key={mode} value={mode}>
                  {MODE_LABELS[mode]}
                </option>
              ))}
            </select>
          )}
        </div>
        {status.effectiveMode !== status.mode && (
          <p className="text-sm">Running as {MODE_LABELS[status.effectiveMode]} here.</p>
        )}
        {!placement && <AutoState status={status} canMutate={canMutate} />}
        {!placement && canMutate && autoNeedsRenewal(status) && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => setAutoOpen(true)}
            disabled={setMode.isPending}
            aria-label={`Turn on Auto again for ${status.label}`}
          >
            Turn on Auto again
          </Button>
        )}
        {autoOpen && (
          <AutoDialog
            status={status}
            saving={setMode.isPending}
            onClose={() => setAutoOpen(false)}
            onConfirm={(confirm) => {
              setAutoOpen(false);
              void save('auto', confirm);
            }}
          />
        )}
        {status.support.issues.map((issue) => (
          <p key={issue.reason} className="text-sm text-muted-foreground">
            {issue.detail}
          </p>
        ))}
        {error !== null && <p className="text-sm text-destructive">{errorMessage(error)}</p>}
        {(status.kind === 'config_set' || status.kind === 'config_tune') && (
          <IgnoreList connectionId={connectionId} kind={status.kind} canMutate={canMutate} />
        )}
      </CardContent>
    </Card>
  );
}

export function SettingsPanel({ connectionId, kinds, canMutate }: SettingsPanelProps) {
  return (
    <div className="space-y-4">
      {!canMutate && (
        <p className="text-sm text-muted-foreground">Only an admin can change modes.</p>
      )}
      <ManagedBySetting connectionId={connectionId} canMutate={canMutate} />
      {kinds.map((status) => (
        <KindRow
          key={status.kind}
          status={status}
          connectionId={connectionId}
          canMutate={canMutate}
        />
      ))}
    </div>
  );
}
