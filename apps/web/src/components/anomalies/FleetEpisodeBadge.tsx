import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { metricsApi } from '@/api/metrics';
import { useConnection } from '@/hooks/useConnection';
import { Badge, badgeVariants } from '@/components/ui/badge';
import { NodeLink } from '@/components/cluster/NodeLink';
import { cn } from '@/lib/utils';
import type { AnomalyEvent } from '@/types/anomaly';

const EPISODE_LOOKBACK_MS = 60_000;
const EPISODE_LIMIT = 1000;

const connectionKey = (e: AnomalyEvent) => e.connectionId ?? e.id;

function firstPerConnection(events: AnomalyEvent[]): AnomalyEvent[] {
  const seen = new Set<string>();
  return [...events]
    .sort((a, b) => a.timestamp - b.timestamp)
    .filter((e) => {
      const key = connectionKey(e);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function splitMembers(events: AnomalyEvent[]): { original: AnomalyEvent[]; late: AnomalyEvent[] } {
  const original = firstPerConnection(events.filter((e) => !e.fleetJoinedLate));
  const originalKeys = new Set(original.map(connectionKey));
  const late = firstPerConnection(
    events.filter((e) => e.fleetJoinedLate && !originalKeys.has(connectionKey(e))),
  );
  return { original, late };
}

type EpisodeEvent = Pick<
  AnomalyEvent,
  'id' | 'timestamp' | 'anomalyType' | 'fleetEpisodeId' | 'clusterWide' | 'affectedConnections' | 'scopeConnections'
>;

export function FleetEpisodeBadge({ event }: { event: EpisodeEvent }) {
  const [open, setOpen] = useState(false);
  const { connections } = useConnection();
  const episode = useQuery({
    queryKey: ['anomaly-fleet-episode', event.id],
    queryFn: () =>
      metricsApi.getAnomalyEvents({
        fleetEpisodeId: event.id,
        startTime: event.timestamp - EPISODE_LOOKBACK_MS,
        limit: EPISODE_LIMIT,
      }),
    enabled: open && event.clusterWide === true,
  });

  if (event.fleetEpisodeId) {
    return <Badge variant="outline">part of a cluster-wide {event.anomalyType}</Badge>;
  }
  if (!event.clusterWide) return null;

  const nameOf = (connectionId?: string) =>
    connections.find((c) => c.id === connectionId)?.name ?? connectionId ?? 'unknown';
  const Chevron = open ? ChevronDown : ChevronRight;
  const { original, late } = splitMembers(episode.data ?? []);
  const renderMember = (member: AnomalyEvent) =>
    member.node ? (
      <NodeLink key={member.id} node={member.node} connectionId={member.connectionId} />
    ) : (
      <span key={member.id} className="font-mono">
        {nameOf(member.connectionId)}
      </span>
    );

  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        className={cn(badgeVariants({ variant: 'secondary' }), 'gap-1 cursor-pointer')}
        onClick={() => setOpen((value) => !value)}
      >
        <Chevron className="w-3 h-3" />
        {event.affectedConnections} of {event.scopeConnections} nodes
      </button>
      {open && (
        <span className="basis-full flex flex-col gap-1 pl-4">
          {episode.isLoading && <span>Loading affected nodes…</span>}
          {episode.isError && <span>Could not load the affected nodes.</span>}
          {original.map(renderMember)}
          {late.length > 0 && (
            <>
              <span className="text-muted-foreground">Joined after the alert:</span>
              {late.map(renderMember)}
            </>
          )}
        </span>
      )}
    </>
  );
}
