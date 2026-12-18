import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { ActionKindStatus, ActionMode } from '@betterdb/shared';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { useActionIgnores, useActionMutations } from '../../../hooks/useActions';
import { errorMessage } from './action-text';

const MODE_LABELS: Record<ActionMode, string> = {
  observe: 'Observe',
  recommend: 'Recommend',
  approve: 'Approve',
  auto: 'Auto',
};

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
  const placement = status.backedBy === 'placement';
  const options = status.selectableModes.includes(status.mode)
    ? status.selectableModes
    : [status.mode, ...status.selectableModes];

  const onChange = async (mode: ActionMode) => {
    setError(null);
    try {
      await setMode.mutateAsync({ connectionId, kind: status.kind, mode });
    } catch (err) {
      setError(err);
    }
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
