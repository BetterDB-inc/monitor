import { Link } from 'react-router-dom';
import type { OperatorDriftStatus } from '@betterdb/shared';
import { Card, CardContent } from '@/components/ui/card';
import { useOperatorDrift } from '../../../hooks/useActions';
import { formatTimeAgo } from '../../../lib/formatters';

const STATUS_TITLE: Record<OperatorDriftStatus, string> = {
  ok: 'Drift the Valkey operator reports',
  not_managed: '',
  not_in_cluster: 'Cannot read the Valkey resource: BetterDB is not in the cluster',
  forbidden: 'Cannot read the Valkey resource: permission denied',
  not_found: 'Cannot read the Valkey resource: not found',
  unreachable: 'Cannot read the Valkey resource: Kubernetes API unreachable',
  no_drift_reporting: 'The operator does not report drift',
  error: 'Cannot read the Valkey resource',
};

// Read only: each fix the operator's drift allows is a proposal in the inbox below.
export function OperatorDriftPanel({ connectionId }: { connectionId: string }) {
  const { data: view, error } = useOperatorDrift(connectionId);
  if (error) {
    return (
      <Card data-testid="operator-drift">
        <CardContent className="pt-6 text-sm text-destructive">
          Could not ask BetterDB for the operator's drift: {error.message}
        </CardContent>
      </Card>
    );
  }
  if (!view || view.status === 'not_managed') return null;
  const where = view.managedBy ? `${view.managedBy.namespace}/${view.managedBy.name}` : '';
  return (
    <Card data-testid="operator-drift" data-status={view.status}>
      <CardContent className="space-y-3 pt-6">
        <div>
          <p className="text-xs text-muted-foreground">
            Valkey {where}
            {view.operatorVersion ? ` · valkey-operator ${view.operatorVersion}` : ''} · read{' '}
            {formatTimeAgo(view.readAt)}
          </p>
          <h3 className={view.status === 'ok' ? 'font-medium' : 'font-medium text-destructive'}>
            {STATUS_TITLE[view.status]}
          </h3>
        </div>
        <p className="text-sm">{view.detail}</p>
        {view.reconciledBy && (
          <p className="text-sm text-muted-foreground">
            {view.reconciledBy} manages this resource: a change BetterDB patches may be put back.
            Proposals default to a diff to copy.
          </p>
        )}
        {view.entries.length > 0 && (
          <table className="w-full text-sm" data-testid="operator-drift-entries">
            <thead className="text-left text-xs text-muted-foreground">
              <tr>
                <th className="py-1">Pod</th>
                <th>Node</th>
                <th>Directive</th>
                <th>Expected</th>
                <th>Live</th>
                <th>BetterDB</th>
              </tr>
            </thead>
            <tbody>
              {view.entries.map((entry) => (
                <tr key={`${entry.pod}/${entry.directive}`} className="align-top border-t">
                  <td className="py-1 font-mono">{entry.pod}</td>
                  <td className="font-mono">{entry.address ?? 'unmapped'}</td>
                  <td className="font-mono">
                    {entry.directive}
                    {entry.declared ? ' (in extraConfig)' : ''}
                  </td>
                  <td className="font-mono">{entry.expected || '""'}</td>
                  <td className="font-mono">{entry.live || '""'}</td>
                  <td className="text-xs">
                    {entry.readOnly ??
                      'BetterDB proposes a fix in the inbox below when it can act on it.'}
                    {entry.related.map((related) => (
                      <Link
                        key={related.actionId}
                        to={related.link}
                        className="block text-primary underline"
                      >
                        Also found by BetterDB: {related.title}
                      </Link>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </CardContent>
    </Card>
  );
}
