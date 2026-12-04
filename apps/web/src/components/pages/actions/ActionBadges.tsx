import type { ActionBlocker } from '@betterdb/shared';
import { Badge } from '@/components/ui/badge';
import { STATE_VARIANTS, stateLabel } from './action-text';

export function StateBadge({ state }: { state: string }) {
  return <Badge variant={STATE_VARIANTS[state] ?? 'outline'}>{stateLabel(state)}</Badge>;
}

export function BlockerList({
  blockers,
  warnings = [],
}: {
  blockers: ActionBlocker[];
  warnings?: ActionBlocker[];
}) {
  if (blockers.length === 0 && warnings.length === 0) return null;
  return (
    <div className="space-y-1 text-sm" data-testid="action-blockers">
      {blockers.map((blocker, index) => (
        <p key={`b${index}`} className="text-destructive">
          {blocker.detail}
        </p>
      ))}
      {warnings.map((warning, index) => (
        <p key={`w${index}`} className="text-yellow-600">
          {warning.detail}
        </p>
      ))}
    </div>
  );
}
