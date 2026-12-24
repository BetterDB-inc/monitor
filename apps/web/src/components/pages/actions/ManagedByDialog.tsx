import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  OPERATOR_REFRESH_DEFAULT_SECONDS,
  normalizeManagedBy,
  type ConnectionManagedBy,
} from '@betterdb/shared';
import { fetchApi } from '../../../api/client';
import { useConnection } from '../../../hooks/useConnection';
import { useConnectionDialog } from '../../../hooks/useConnectionDialog';
import { actionKindsKey, operatorDriftKey } from '../../../hooks/useActions';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

type Operator = 'none' | 'hyperspike';

const FIELD_CLASS =
  'w-full px-3 py-2 border rounded-md bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary';

interface ManagedByDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  connectionId: string;
  managedBy: ConnectionManagedBy | undefined;
  onSaved: () => Promise<void> | void;
}

function describeManagedBy(managedBy: ConnectionManagedBy | undefined): string {
  return managedBy
    ? `Managed by ${managedBy.kind}: ${managedBy.namespace}/${managedBy.name}`
    : 'Not managed by an operator';
}

export function ManagedByDialog({
  open,
  onOpenChange,
  connectionId,
  managedBy,
  onSaved,
}: ManagedByDialogProps) {
  const [operator, setOperator] = useState<Operator>('none');
  const [namespace, setNamespace] = useState('');
  const [name, setName] = useState('');
  const [refreshSeconds, setRefreshSeconds] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [wasOpen, setWasOpen] = useState(false);

  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setOperator(managedBy ? managedBy.kind : 'none');
      setNamespace(managedBy?.namespace ?? '');
      setName(managedBy?.name ?? '');
      setRefreshSeconds(
        managedBy?.refreshSeconds === undefined ? '' : String(managedBy.refreshSeconds),
      );
      setError(null);
    }
  }

  const send = async (value: ConnectionManagedBy | null) => {
    setSaving(true);
    setError(null);
    try {
      await fetchApi(`/connections/${connectionId}/managed-by`, {
        method: 'PATCH',
        body: JSON.stringify({ managedBy: value }),
      });
      await onSaved();
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save the managing operator');
    } finally {
      setSaving(false);
    }
  };

  const save = async () => {
    if (operator === 'none') {
      await send(null);
      return;
    }
    const refresh = refreshSeconds.trim();
    const result = normalizeManagedBy({
      kind: operator,
      namespace: namespace.trim(),
      name: name.trim(),
      ...(refresh ? { refreshSeconds: Number(refresh) } : {}),
    });
    if (!result.ok) {
      setError(result.error);
      return;
    }
    await send(result.managedBy);
  };

  const dismiss = (next: boolean) => {
    if (!saving) {
      onOpenChange(next);
    }
  };

  return (
    <Dialog open={open} onOpenChange={dismiss}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Managing operator</DialogTitle>
          <DialogDescription>
            Name the Kubernetes operator resource that runs this Valkey, so BetterDB can show the
            config drift the operator reports.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div>
            <label htmlFor="managed-by-operator" className="block text-xs font-medium mb-1">
              Operator
            </label>
            <select
              id="managed-by-operator"
              value={operator}
              onChange={(event) => setOperator(event.target.value as Operator)}
              className={FIELD_CLASS}
            >
              <option value="none">None</option>
              <option value="hyperspike">Hyperspike valkey-operator</option>
            </select>
            <p className="text-xs text-muted-foreground mt-1">
              BetterDB reads drift from the Valkey resource with its own ServiceAccount. It needs
              get and patch on that resource; see the Helm chart's hyperspikeOperator values.
            </p>
          </div>
          {operator === 'hyperspike' && (
            <>
              <div>
                <label htmlFor="managed-by-namespace" className="block text-xs font-medium mb-1">
                  Namespace
                </label>
                <input
                  id="managed-by-namespace"
                  value={namespace}
                  onChange={(event) => setNamespace(event.target.value)}
                  placeholder="valkey"
                  spellCheck={false}
                  className={FIELD_CLASS}
                />
              </div>
              <div>
                <label htmlFor="managed-by-name" className="block text-xs font-medium mb-1">
                  Valkey resource name
                </label>
                <input
                  id="managed-by-name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="cache"
                  spellCheck={false}
                  className={FIELD_CLASS}
                />
              </div>
              <div>
                <label htmlFor="managed-by-refresh" className="block text-xs font-medium mb-1">
                  Drift check interval in seconds (optional)
                </label>
                <input
                  id="managed-by-refresh"
                  type="number"
                  min={1}
                  step={1}
                  inputMode="numeric"
                  value={refreshSeconds}
                  onChange={(event) => setRefreshSeconds(event.target.value)}
                  placeholder={String(OPERATOR_REFRESH_DEFAULT_SECONDS)}
                  className={FIELD_CLASS}
                />
                <p className="text-xs text-muted-foreground mt-1">
                  The operator's nodeStatusRefresh. BetterDB cannot read it.
                </p>
              </div>
            </>
          )}
        </div>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          {managedBy && (
            <Button type="button" variant="outline" onClick={() => send(null)} disabled={saving}>
              Not managed
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={saving}
          >
            Cancel
          </Button>
          <Button type="button" onClick={save} disabled={saving}>
            {saving ? 'Saving...' : 'Save'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface ManagedBySettingProps {
  connectionId: string;
  canMutate?: boolean;
}

export function ManagedBySetting({ connectionId, canMutate = true }: ManagedBySettingProps) {
  const { connections, refreshConnections } = useConnection();
  const dialog = useConnectionDialog(connectionId);
  const queryClient = useQueryClient();
  const managedBy = connections.find((connection) => connection.id === connectionId)?.managedBy;
  // The kinds' support and the drift panel both follow the setting: read them again now
  // rather than at their next poll.
  const onSaved = async () => {
    await refreshConnections();
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: actionKindsKey(connectionId) }),
      queryClient.invalidateQueries({ queryKey: operatorDriftKey(connectionId) }),
    ]);
  };

  return (
    <div className="flex items-center gap-2 text-sm" data-testid="managed-by-setting">
      <span>{describeManagedBy(managedBy)}</span>
      {canMutate && (
        <Button type="button" variant="outline" size="sm" onClick={() => dialog.onOpenChange(true)}>
          Change
        </Button>
      )}
      <ManagedByDialog
        key={connectionId}
        open={dialog.open}
        onOpenChange={dialog.onOpenChange}
        connectionId={connectionId}
        managedBy={managedBy}
        onSaved={onSaved}
      />
    </div>
  );
}
