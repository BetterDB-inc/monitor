import { useMemo, useCallback, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { CLUSTER_NODE_PARAM } from '@betterdb/shared';
import { Card, CardHeader, CardTitle, CardContent } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { EmptyState } from '../components/ui/empty-state';
import { Skeleton } from '../components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs';
import { Badge } from '../components/ui/badge';
import { RefreshCw, Server, Info, MapPin } from 'lucide-react';
import { useCluster } from '../hooks/useCluster';
import { usePolling } from '../hooks/usePolling';
import { useConnection } from '../hooks/useConnection';
import { useConnectionDialog } from '../hooks/useConnectionDialog';
import { useClusterTab } from '../hooks/useClusterTab';
import { useClusterDisagreements } from '../hooks/useClusterDisagreements';
import { useNodeCollection } from '../hooks/useNodeCollection';
import { metricsApi } from '../api/metrics';
import { ClusterHealthCard } from '../components/cluster/ClusterHealthCard';
import { ClusterTopology } from '../components/cluster/ClusterTopology';
import { SlotHeatmap } from '../components/cluster/SlotHeatmap';
import { ClusterNodesTable } from '../components/cluster/ClusterNodesTable';
import { AvailabilityZonesDialog } from '../components/cluster/AvailabilityZonesDialog';
import { NodeStatsComparison } from '../components/cluster/NodeStatsComparison';
import { ClusterSlowlog } from '../components/cluster/ClusterSlowlog';
import { ReplicationLag } from '../components/cluster/ReplicationLag';
import { SlotMigrations } from '../components/cluster/SlotMigrations';
import { RaftHealthPanel } from '../components/cluster/RaftHealthPanel';
import { PlacementCard } from '../components/cluster/PlacementCard';
import { ScaleRecommendationCard } from '../components/cluster/ScaleRecommendationCard';
import {
  ClusterDisagreements,
  ClusterDisagreementsLoading,
  ClusterDisagreementsLocked,
} from '../components/cluster/ClusterDisagreements';
import { TopologyDivergenceBanner } from '../components/anomalies/TopologyDivergenceBanner';
import { buildSlotNodeMap } from '../types/cluster';
import { formatBytes, formatDurationUs } from '../lib/utils';

export function ClusterDashboard() {
  const { currentConnection, refreshConnections } = useConnection();
  const {
    isClusterMode,
    isLoading,
    error,
    info,
    nodes,
    primaries,
    emptyPrimaries,
    failedPrimaries,
    replicas,
    slotStats,
    slotStatsFailedNodes,
    hasSlotStats,
    health,
    refetch,
  } = useCluster();

  // Stabilize fetcher functions to prevent unnecessary re-renders
  const nodeStatsFetcher = useCallback(
    (signal?: AbortSignal) => metricsApi.getClusterNodeStats(signal),
    []
  );

  const migrationsFetcher = useCallback(
    (signal?: AbortSignal) => metricsApi.getSlotMigrations(signal),
    []
  );

  // Only enable polling once we have successfully loaded cluster nodes
  // Use useMemo to prevent re-enabling when isLoading toggles during refresh
  const shouldPoll = useMemo(() => {
    return isClusterMode && nodes.length > 0;
  }, [isClusterMode, nodes.length]);

  const { data: nodeStats } = usePolling({
    fetcher: nodeStatsFetcher,
    interval: 5000,
    enabled: shouldPoll,
    refetchKey: currentConnection?.id,
  });

  const { data: migrations } = usePolling({
    fetcher: migrationsFetcher,
    interval: 5000,
    enabled: shouldPoll,
    refetchKey: currentConnection?.id,
  });

  // Authoritative Raft quorum-loss signal from the backend detector. The outage
  // role flaps, so we don't rely on the CLUSTER INFO snapshot alone to decide the
  // Raft Health card is in trouble — an active raft_health event pins it.
  const { data: raftHealthEvents } = usePolling<Array<{ id: string; severity: string }>>({
    fetcher: () => metricsApi.getAnomalyEvents({ metricType: 'raft_health', activeOnly: true }),
    interval: 5000,
    enabled: isClusterMode,
    refetchKey: currentConnection?.id,
  });
  const raftOutageActive = (raftHealthEvents ?? []).some((e) => e.severity === 'critical');

  const [tab, setTab] = useClusterTab();
  const disagreements = useClusterDisagreements(currentConnection?.id, shouldPoll);
  const openDisagreements = (disagreements.summary?.disagreements ?? []).filter(
    (line) => line.open,
  );
  const [searchParams] = useSearchParams();
  const focusNodeId = searchParams.get(CLUSTER_NODE_PARAM);
  const { collection, refresh: refreshCollection } = useNodeCollection(
    currentConnection?.id,
    shouldPoll && tab === 'nodes',
  );
  const handleNodeConnected = useCallback(async () => {
    await refreshConnections();
    await refreshCollection();
  }, [refreshConnections, refreshCollection]);

  // Memoize slot-to-node mapping separately for reuse
  const slotNodeMap = useMemo(() => buildSlotNodeMap(nodes), [nodes]);

  // CPU and network per slot only come back with cluster-slot-stats-enabled.
  const tracksUsage = useMemo(
    () => !!slotStats && Object.values(slotStats).some((s) => s.cpu_usec !== undefined),
    [slotStats]
  );
  const [slotRank, setSlotRank] = useState<'keys' | 'cpu'>('keys');
  // Drop a CPU pick once CPU data goes away, so it can't silently come back
  // when the counters do.
  if (!tracksUsage && slotRank === 'cpu') {
    setSlotRank('keys');
  }
  const rankByCpu = tracksUsage && slotRank === 'cpu';

  const topSlots = useMemo(() => {
    if (!slotStats) return [];

    return Object.entries(slotStats)
      .map(([slot, stats]) => {
        const slotNum = parseInt(slot, 10);
        // Skip invalid slot numbers
        if (isNaN(slotNum)) return null;

        return {
          slot: slotNum,
          keyCount: stats.key_count,
          cpuUsec: stats.cpu_usec ?? 0,
          bytesIn: stats.network_bytes_in ?? 0,
          bytesOut: stats.network_bytes_out ?? 0,
          nodeId: slotNodeMap.get(slotNum) || 'unknown',
        };
      })
      .filter((s): s is NonNullable<typeof s> => s !== null && (rankByCpu ? s.cpuUsec : s.keyCount) > 0)
      .sort((a, b) => (rankByCpu ? b.cpuUsec - a.cpuUsec : b.keyCount - a.keyCount))
      .slice(0, 10);
  }, [slotStats, slotNodeMap, rankByCpu]);

  const zonesDialog = useConnectionDialog(currentConnection?.id);
  const handleZonesSaved = async () => {
    await refreshConnections();
    refetch();
  };

  // Find node address by ID
  const getNodeAddress = (nodeId: string): string => {
    const node = nodes.find((n) => n.id === nodeId);
    return node?.address || nodeId.substring(0, 12);
  };

  // Checked first: the cluster state can still be the previous connection's
  // right after switching to a proxy.
  if (currentConnection?.capabilities?.isProxy) {
    return (
      <div className="space-y-6">
        <div>
          <h1 className="text-3xl font-bold">Cluster Overview</h1>
        </div>
        <EmptyState
          icon={Server}
          title="Connected through valkey-proxy"
          description="valkey-proxy presents the cluster as one server, so the cluster views aren't available through it. Add one of the cluster's nodes as a connection to see them."
        />
      </div>
    );
  }

  if (isLoading) {
    return (
      <div className="space-y-6">
        <div>
          <h1 className="text-3xl font-bold">Cluster Overview</h1>
          <p className="text-muted-foreground">Loading cluster information...</p>
        </div>
        <div className="grid md:grid-cols-4 gap-4">
          <Skeleton className="h-[200px]" />
          <Skeleton className="h-[200px] md:col-span-3" />
        </div>
      </div>
    );
  }

  if (!isClusterMode) {
    return (
      <div className="space-y-6">
        <div>
          <h1 className="text-3xl font-bold">Cluster Overview</h1>
        </div>
        <EmptyState
          icon={Server}
          title="Standalone Mode"
          description="This instance is running in standalone mode. Cluster features are available when connected to a Valkey/Redis cluster."
        />
      </div>
    );
  }

  if (error) {
    return (
      <div className="space-y-6">
        <div>
          <h1 className="text-3xl font-bold">Cluster Overview</h1>
        </div>
        <Card>
          <CardContent className="pt-6">
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <Info className="w-16 h-16 text-destructive mb-4 opacity-50" />
              <h3 className="text-xl font-semibold mb-2 text-destructive">Error Loading Cluster</h3>
              <p className="text-muted-foreground max-w-md">
                {error instanceof Error ? error.message : 'An unknown error occurred'}
              </p>
              <button
                type="button"
                onClick={refetch}
                className="mt-4 px-4 py-2 bg-primary text-primary-foreground rounded-md hover:bg-primary/90"
              >
                Retry
              </button>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex justify-between items-center">
        <div>
          <h1 className="text-3xl font-bold">Cluster Overview</h1>
          <p className="text-muted-foreground">
            Monitoring {primaries.length} {primaries.length === 1 ? 'primary' : 'primaries'} and{' '}
            {replicas.length} {replicas.length === 1 ? 'replica' : 'replicas'}
          </p>
          {emptyPrimaries.length > 0 && (
            <p
              className="text-xs text-muted-foreground mt-0.5"
              title="Normal for under a minute while a node joins; if it persists, check the topology divergence finding."
            >
              {emptyPrimaries.length}{' '}
              {emptyPrimaries.length === 1 ? 'slotless primary' : 'slotless primaries'} (
              {emptyPrimaries
                .map((n) => `${n.address.split('@')[0]}, ${n.id.slice(0, 7)}…`)
                .join('; ')}
              )
            </p>
          )}
          {failedPrimaries.length > 0 && (
            <p className="text-xs text-destructive mt-0.5">
              {failedPrimaries.length}{' '}
              {failedPrimaries.length === 1 ? 'failed primary' : 'failed primaries'} (
              {failedPrimaries
                .map((n) => `${n.address.split('@')[0]}, ${n.id.slice(0, 7)}…`)
                .join('; ')}
              )
            </p>
          )}
        </div>
        <div className="flex items-center gap-2">
          {currentConnection && currentConnection.connectionType !== 'agent' && (
            <Button type="button" variant="outline" onClick={() => zonesDialog.onOpenChange(true)}>
              <MapPin className="w-4 h-4" />
              Availability zones
            </Button>
          )}
          <button
            type="button"
            onClick={refetch}
            className="flex items-center gap-2 px-4 py-2 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 transition-colors"
          >
            <RefreshCw className="w-4 h-4" />
            Refresh
          </button>
        </div>
      </div>

      {currentConnection && (
        <AvailabilityZonesDialog
          key={currentConnection.id}
          open={zonesDialog.open}
          onOpenChange={zonesDialog.onOpenChange}
          connectionId={currentConnection.id}
          nodes={nodes}
          zones={currentConnection.nodeAvailabilityZones}
          onSaved={handleZonesSaved}
        />
      )}

      {/* Tabs */}
      <Tabs value={tab} onValueChange={setTab} className="space-y-4">
        <TabsList>
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="nodes">Nodes</TabsTrigger>
          <TabsTrigger value="replication">Replication</TabsTrigger>
          <TabsTrigger value="slowlog">Slowlog</TabsTrigger>
          <TabsTrigger
            value="disagreements"
            className="gap-2"
            aria-label={
              openDisagreements.length > 0
                ? `Disagreements, ${openDisagreements.length} open`
                : 'Disagreements'
            }
          >
            Disagreements
            {openDisagreements.length > 0 && (
              <Badge
                variant={
                  openDisagreements.some((line) => line.severity === 'critical')
                    ? 'destructive'
                    : 'warning'
                }
              >
                {openDisagreements.length}
              </Badge>
            )}
          </TabsTrigger>
        </TabsList>

        {/* Overview Tab */}
        <TabsContent value="overview" className="space-y-4">
          <TopologyDivergenceBanner disagreements={openDisagreements} />

          {/* Raft (Cluster V2) health — self-hides in legacy gossip mode */}
          <RaftHealthPanel clusterInfo={info} outageActive={raftOutageActive} />

          {/* Health Card + Topology */}
          <div className="grid md:grid-cols-4 gap-4">
            <div className="md:col-span-1">
              <ClusterHealthCard
                health={health}
                masterCount={primaries.length}
                emptyMasterCount={emptyPrimaries.length}
                failedMasterCount={failedPrimaries.length}
                replicaCount={replicas.length}
              />
            </div>
            <div className="md:col-span-3">
              <ClusterTopology nodes={nodes} nodeStats={nodeStats || undefined} />
            </div>
          </div>

          {/* Heatmap + Migrations */}
          <div className="grid md:grid-cols-2 gap-4">
            <SlotHeatmap
              slotStats={slotStats}
              failedNodes={slotStatsFailedNodes}
              nodes={nodes}
              hasSlotStats={hasSlotStats}
            />
            <SlotMigrations migrations={migrations || undefined} />
          </div>

          <PlacementCard connectionId={currentConnection?.id} />

          <ScaleRecommendationCard connectionId={currentConnection?.id} />

          {/* Top Slots */}
          <Card>
            <CardHeader className="flex flex-row items-start justify-between gap-4 space-y-0">
              <div>
                <CardTitle className="text-lg">
                  {rankByCpu ? 'Top Slots by CPU' : 'Top Slots by Key Count'}
                </CardTitle>
                <p className="text-sm text-muted-foreground mt-1">
                  {rankByCpu
                    ? 'Slots that have used the most CPU since their node started tracking them'
                    : tracksUsage || !hasSlotStats
                      ? 'Slots with the highest number of keys'
                      : 'Slots with the highest number of keys. Set cluster-slot-stats-enabled to also rank slots by CPU and network.'}
                </p>
              </div>
              {tracksUsage && (
                <div className="flex gap-1 shrink-0">
                  <Button
                    size="sm"
                    aria-pressed={!rankByCpu}
                    variant={rankByCpu ? 'outline' : 'default'}
                    onClick={() => setSlotRank('keys')}
                  >
                    Keys
                  </Button>
                  <Button
                    size="sm"
                    aria-pressed={rankByCpu}
                    variant={rankByCpu ? 'default' : 'outline'}
                    onClick={() => setSlotRank('cpu')}
                  >
                    CPU
                  </Button>
                </div>
              )}
            </CardHeader>
            <CardContent>
              {hasSlotStats && topSlots.length > 0 ? (
                <div className="space-y-2">
                  {topSlots.map((slotData, idx) => (
                    <div
                      key={slotData.slot}
                      className="flex items-center justify-between p-3 bg-muted/30 rounded text-sm"
                    >
                      <div className="flex items-center gap-3">
                        <div className="text-xs font-medium text-muted-foreground w-6">
                          #{idx + 1}
                        </div>
                        <div>
                          <div className="font-medium">Slot {slotData.slot}</div>
                          <div className="text-xs text-muted-foreground font-mono">
                            {getNodeAddress(slotData.nodeId)}
                          </div>
                        </div>
                      </div>
                      {rankByCpu ? (
                        <div className="text-right">
                          <div className="font-bold">{formatDurationUs(slotData.cpuUsec)}</div>
                          <div className="text-xs text-muted-foreground">
                            {slotData.keyCount.toLocaleString()} keys · {formatBytes(slotData.bytesIn)} in ·{' '}
                            {formatBytes(slotData.bytesOut)} out
                          </div>
                        </div>
                      ) : (
                        <div className="text-right">
                          <div className="font-bold">{slotData.keyCount.toLocaleString()}</div>
                          <div className="text-xs text-muted-foreground">keys</div>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              ) : hasSlotStats ? (
                <EmptyState
                  variant="inline"
                  icon={Info}
                  title={rankByCpu ? 'No slot has used CPU yet' : 'No keys found in cluster'}
                />
              ) : (
                <EmptyState
                  variant="inline"
                  icon={Info}
                  title="Slot statistics not available"
                  description="Requires Valkey 8.0+"
                />
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* Nodes Tab */}
        <TabsContent value="nodes" className="space-y-4">
          <NodeStatsComparison nodeStats={nodeStats || undefined} />
          <ClusterNodesTable
            nodes={nodes}
            focusNodeId={focusNodeId}
            collection={collection}
            clusterConnection={currentConnection}
            onNodeConnected={handleNodeConnected}
          />
        </TabsContent>

        {/* Replication Tab */}
        <TabsContent value="replication" className="space-y-4">
          <ReplicationLag nodes={nodes} nodeStats={nodeStats || undefined} />
        </TabsContent>

        {/* Slowlog Tab */}
        <TabsContent value="slowlog" className="space-y-4">
          <ClusterSlowlog />
        </TabsContent>

        <TabsContent value="disagreements" className="space-y-4">
          {disagreements.licenseLoading ? (
            <ClusterDisagreementsLoading />
          ) : disagreements.licensed ? (
            <ClusterDisagreements
              summary={disagreements.summary}
              receivedAt={disagreements.receivedAt}
              error={disagreements.error}
              onAskEveryNode={disagreements.askEveryNode}
              asking={disagreements.asking}
              askError={disagreements.askError}
              connectionId={currentConnection?.id}
            />
          ) : (
            <ClusterDisagreementsLocked />
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
