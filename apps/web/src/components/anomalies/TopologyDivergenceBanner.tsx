import { useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle } from 'lucide-react';
import { incidentEventPath } from '@betterdb/shared';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert.tsx';
import { Button } from '@/components/ui/button';
import type { DisagreementLine } from '@/types/anomaly';

export function TopologyDivergenceBanner({
  disagreements,
}: {
  disagreements: DisagreementLine[];
}) {
  const [snoozed, setSnoozed] = useState<Set<string>>(new Set());

  const snoozeKey = (line: DisagreementLine) => `${line.eventId}:${line.id}`;

  const active = disagreements.filter(
    (line) => line.confirmed && line.eventId !== null && !snoozed.has(snoozeKey(line)),
  );

  if (active.length === 0) return null;

  const snooze = (key: string) => {
    setSnoozed((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  };

  return (
    <div className="space-y-2">
      {active.map((line) => {
        const isCritical = line.severity === 'critical';
        const at = line.eventAt ?? line.since ?? line.lastSeenAt;
        return (
          <Alert
            key={line.id}
            role={isCritical ? 'alert' : 'status'}
            variant={isCritical ? 'destructive' : 'default'}
            className={
              isCritical ? 'border-destructive' : 'border-yellow-500 text-yellow-500'
            }
          >
            <AlertTriangle className="w-4 h-4" />
            <AlertTitle>Cluster view disagreement</AlertTitle>
            <AlertDescription>
              <p className="font-medium">{line.text}</p>
              <div className="mt-2 flex items-center gap-2">
                <Button size="sm" variant="outline" asChild>
                  <Link
                    to={incidentEventPath(
                      line.eventId!,
                      at,
                      line.eventConnectionId ?? undefined,
                    )}
                  >
                    View anomaly
                  </Link>
                </Button>
                <Button size="sm" variant="outline" onClick={() => snooze(snoozeKey(line))}>
                  Snooze
                </Button>
              </div>
            </AlertDescription>
          </Alert>
        );
      })}
    </div>
  );
}
