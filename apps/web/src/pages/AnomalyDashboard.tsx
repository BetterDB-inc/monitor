import { useState, useMemo } from 'react';
import { QueryErrorState, findExternalUnsupportedError } from '../components/QueryErrorState';
import { useSearchParams } from 'react-router-dom';
import { Feature, type ServedClusterNodeRef } from '@betterdb/shared';
import { usePolling } from '../hooks/usePolling';
import { useConnection } from '../hooks/useConnection';
import { useLicense } from '../hooks/useLicense';
import { usePlacement } from '../hooks/usePlacement';
import { metricsApi } from '../api/metrics';
import { DateRangePicker, DateRange } from '../components/ui/date-range-picker';
import { dateRangeFromParams } from '../components/ui/date-range';
import { Button } from '../components/ui/button';
import { Card, CardHeader, CardTitle, CardContent } from '../components/ui/card';
import { EmptyState } from '../components/ui/empty-state';
import { CaptureOnNextModal, type CaptureOnNextContext } from './anomalies/capture-on-next-modal';
import { DataLossAlertBanner } from '../components/anomalies/DataLossAlertBanner';
import { ThresholdsLink } from '../components/anomalies/ThresholdsLink';
import { NodeLink } from '../components/cluster/NodeLink';
import { FleetEpisodeBadge } from '../components/anomalies/FleetEpisodeBadge';
import { LatencyRegressionBanner } from '../components/anomalies/LatencyRegressionBanner';
import { RaftHealthBanner } from '../components/anomalies/RaftHealthBanner';
import { ReplicaSlotStateBanner } from '../components/anomalies/ReplicaSlotStateBanner';
import { FanoutCoverageNotice } from '../components/anomalies/FanoutCoverageNotice';
import { HotShardCaptureNotice } from '../components/anomalies/HotShardCaptureNotice';
import { RebalanceRuns } from '../components/anomalies/RebalanceRuns';
import { RebalanceSuggestion } from '../components/anomalies/RebalanceSuggestion';
import { ReplicationDivergencePanel } from '../components/anomalies/ReplicationDivergencePanel';
import { formatValue } from '../lib/formatters';
import {
  SEVERITY_CONFIG,
  PATTERN_CONFIG,
  formatTime,
  metricLabel,
} from '../components/anomalies/anomaly-display';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs';
import { GroupIncidentLink } from '../components/anomalies/incidents/GroupIncidentLink';
import { IncidentList } from '../components/anomalies/incidents/IncidentList';
import { dateRangeQuery } from '../components/anomalies/incidents/incident-summary';
import { IncidentNotice } from '../components/anomalies/incidents/IncidentNotice';
import type { FanoutCoverage, IncidentTimeline, ReplicaDivergenceHistory } from '../types/anomaly';
import {
  AlertTriangle,
  AlertCircle,
  Info,
  TrendingUp,
  TrendingDown,
  Activity,
  ChevronDown,
  ChevronRight,
} from 'lucide-react';
import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  BarChart,
  Bar,
} from 'recharts';

interface AnomalyEvent {
  id: string;
  timestamp: number;
  metricType: string;
  anomalyType: 'spike' | 'drop';
  severity: 'info' | 'warning' | 'critical';
  value: number;
  baseline: number;
  stdDev: number;
  zScore: number;
  message: string;
  correlationId?: string;
  resolved?: boolean;
  connectionId?: string;
  node?: ServedClusterNodeRef;
  fleetEpisodeId?: string;
  clusterWide?: boolean;
  affectedConnections?: number;
  scopeConnections?: number;
}

interface CorrelatedGroup {
  correlationId: string;
  timestamp: number;
  pattern: string;
  diagnosis: string;
  recommendations: string[];
  severity: 'info' | 'warning' | 'critical';
  anomalies: AnomalyEvent[];
  truncated?: boolean;
}

interface AnomalySummary {
  totalEvents: number;
  totalGroups: number;
  bySeverity: Record<string, number>;
  byMetric: Record<string, number>;
  byPattern: Record<string, number>;
  activeEvents: number;
  resolvedEvents: number;
}

interface MetricBaselineBuffer {
  metricType: string;
  mean: number;
  stdDev: number;
  isReady: boolean;
}

export function formatRelatedCount(group: { anomalies: unknown[]; truncated?: boolean }): string {
  return `${group.anomalies.length}${group.truncated ? '+' : ''}`;
}

const INCIDENT_LIST_LIMIT = 200;
const INCIDENT_POLL_MS = 30_000;

export function AnomalyDashboard() {
  const { currentConnection } = useConnection();
  const { status: placement, error: placementError } = usePlacement(
    currentConnection?.id,
    currentConnection?.capabilities?.clusterEnabled === true,
  );
  const { hasFeature } = useLicense();
  const captureActionEnabled =
    hasFeature(Feature.MONITOR_ANOMALY_TRIGGER) && !!currentConnection?.id;
  const canCaptureNext = (anomaly: { connectionId?: string }) =>
    captureActionEnabled &&
    (anomaly.connectionId === undefined || anomaly.connectionId === currentConnection?.id);
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = searchParams.get('tab') === 'incidents' ? 'incidents' : 'overview';
  const overviewOpen = tab === 'overview';
  const setTab = (value: string) => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value === 'incidents') next.set('tab', 'incidents');
        else next.delete('tab');
        return next;
      },
      { replace: true },
    );
  };
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
  const [captureContext, setCaptureContext] = useState<CaptureOnNextContext | undefined>();
  const [captureModalOpen, setCaptureModalOpen] = useState(false);

  function openCaptureModal(
    anomaly: { metricType: string; anomalyType: string },
    source: CaptureOnNextContext['source'],
  ) {
    if (!currentConnection?.id) {
      return;
    }
    setCaptureContext({
      connectionId: currentConnection.id,
      metricType: anomaly.metricType,
      metricLabel: metricLabel(anomaly.metricType),
      anomalyType: anomaly.anomalyType,
      source,
    });
    setCaptureModalOpen(true);
  }

  const startParam = searchParams.get('start');
  const endParam = searchParams.get('end');
  const dateRange = useMemo(
    () => dateRangeFromParams(startParam, endParam),
    [startParam, endParam],
  );

  const startTime = dateRange?.from ? dateRange.from.getTime() : undefined;
  const endTime = dateRange?.to ? dateRange.to.getTime() : undefined;
  const rangeQuery = dateRangeQuery(startTime, endTime);
  const rangeKey = `${currentConnection?.id ?? ''}:${startTime ?? ''}:${endTime ?? ''}`;

  const changeDateRange = (range: DateRange | undefined) => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (range?.from && range?.to) {
          next.set('start', String(range.from.getTime()));
          next.set('end', String(range.to.getTime()));
        } else {
          next.delete('start');
          next.delete('end');
        }
        return next;
      },
      { replace: true },
    );
  };

  const { data: summary, error: summaryError } = usePolling<AnomalySummary>({
    fetcher: () => metricsApi.getAnomalySummary({ startTime, endTime }),
    interval: 5000,
    enabled: overviewOpen,
    refetchKey: rangeKey,
    keepPreviousDataFor: currentConnection?.id,
  });

  const { data: events, error: eventsError } = usePolling<AnomalyEvent[]>({
    fetcher: () => metricsApi.getAnomalyEvents({ startTime, endTime }),
    interval: 5000,
    enabled: overviewOpen,
    refetchKey: rangeKey,
    keepPreviousDataFor: currentConnection?.id,
  });

  // Data-loss banner must surface active incidents regardless of the chosen
  // date range, so it uses a dedicated unfiltered feed rather than `events`
  // (which the date picker narrows and could scroll the incident out of view).
  const { data: dataLossEvents } = usePolling<AnomalyEvent[]>({
    fetcher: () => metricsApi.getAnomalyEvents({ metricType: 'dataset_keys', activeOnly: true }),
    interval: 5000,
    refetchKey: currentConnection?.id,
  });

  // Same reasoning for the P99 regression banner: a critical upgrade regression
  // must not be hidden by the date picker, so it gets its own unfiltered feed.
  const { data: latencyRegressionEvents } = usePolling<AnomalyEvent[]>({
    fetcher: () => metricsApi.getAnomalyEvents({ metricType: 'command_p99', activeOnly: true }),
    interval: 5000,
    refetchKey: currentConnection?.id,
  });

  // Raft (Cluster V2) quorum-loss is a critical incident that must surface
  // regardless of the date picker, so it gets its own unfiltered active feed.
  const { data: raftHealthEvents } = usePolling<AnomalyEvent[]>({
    fetcher: () => metricsApi.getAnomalyEvents({ metricType: 'raft_health', activeOnly: true }),
    interval: 5000,
    refetchKey: currentConnection?.id,
  });

  // A replica stuck in slot-migration state (valkey#1664) is a silent, active
  // inconsistency that must surface regardless of the date picker.
  const { data: replicaSlotStateEvents } = usePolling<AnomalyEvent[]>({
    fetcher: () =>
      metricsApi.getAnomalyEvents({ metricType: 'replica_slot_state', activeOnly: true }),
    interval: 5000,
    refetchKey: currentConnection?.id,
  });

  // Which of the selected connection's other primaries the per-node fan-out
  // reached. Not narrowed by the date picker: a Sentinel without data-node
  // credentials, or a primary that cannot be reached, is a gap right now.
  const { data: fanoutCoverage, error: fanoutCoverageError } = usePolling<FanoutCoverage[]>({
    fetcher: () => (currentConnection?.id ? metricsApi.getAnomalyCoverage() : Promise.resolve([])),
    interval: 10000,
    refetchKey: currentConnection?.id,
  });

  const { data: groups, error: groupsError } = usePolling<CorrelatedGroup[]>({
    fetcher: () => metricsApi.getAnomalyGroups({ startTime, endTime }),
    interval: 5000,
    enabled: overviewOpen,
    refetchKey: rangeKey,
    keepPreviousDataFor: currentConnection?.id,
  });

  const {
    data: incidents,
    error: incidentsError,
    loading: incidentsLoading,
    isPlaceholder: incidentsPlaceholder,
  } = usePolling<IncidentTimeline[]>({
    fetcher: (signal) =>
      metricsApi.getIncidents({ startTime, endTime, limit: INCIDENT_LIST_LIMIT + 1 }, signal),
    interval: INCIDENT_POLL_MS,
    enabled: tab === 'incidents',
    refetchKey: rangeKey,
    keepPreviousDataFor: currentConnection?.id,
  });

  const { data: replicationDivergence, error: replicationDivergenceError } = usePolling<
    ReplicaDivergenceHistory[]
  >({
    fetcher: () =>
      currentConnection?.id ? metricsApi.getReplicationDivergence() : Promise.resolve([]),
    interval: 10000,
    enabled: overviewOpen,
    refetchKey: currentConnection?.id,
  });

  const { data: buffers, error: buffersError } = usePolling<MetricBaselineBuffer[]>({
    fetcher: () => metricsApi.getAnomalyBuffers(),
    interval: 10000,
    enabled: overviewOpen,
    refetchKey: currentConnection?.id,
  });

  const toggleGroup = (id: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // Timeline data for chart
  const timelineData = useMemo(() => {
    const effectiveRangeMs =
      startTime != null
        ? // eslint-disable-next-line react-hooks/purity
          (endTime ?? Date.now()) - startTime
        : 24 * 3_600_000;
    if (!events?.length || effectiveRangeMs <= 0) return [];

    const bucketSize = effectiveRangeMs / 60; // 60 buckets
    const buckets: Record<number, { critical: number; warning: number; info: number }> = {};

    for (const event of events) {
      const bucket = Math.floor(event.timestamp / bucketSize) * bucketSize;
      if (!buckets[bucket]) buckets[bucket] = { critical: 0, warning: 0, info: 0 };
      buckets[bucket][event.severity]++;
    }

    return Object.entries(buckets)
      .sort(([a], [b]) => parseInt(a) - parseInt(b))
      .map(([ts, counts]) => ({ time: formatTime(parseInt(ts)), ...counts }));
  }, [events, startTime, endTime]);

  // Metrics breakdown for bar chart
  const metricsData = useMemo(() => {
    if (!summary?.byMetric) return [];
    return Object.entries(summary.byMetric)
      .map(([metric, count]) => ({ metric: metricLabel(metric), count }))
      .sort((a, b) => (b.count as number) - (a.count as number))
      .slice(0, 8);
  }, [summary]);

  const unsupportedError = findExternalUnsupportedError(
    summaryError,
    eventsError,
    groupsError,
    buffersError,
  );

  return (
    <div className="space-y-6">
      <QueryErrorState error={unsupportedError} />
      <DataLossAlertBanner events={dataLossEvents ?? undefined} />
      <LatencyRegressionBanner events={latencyRegressionEvents ?? undefined} />
      <RaftHealthBanner events={raftHealthEvents ?? undefined} />
      <ReplicaSlotStateBanner events={replicaSlotStateEvents ?? undefined} />
      <HotShardCaptureNotice connectionId={currentConnection?.id} />
      <RebalanceRuns
        connectionId={currentConnection?.id}
        showHistory={currentConnection?.capabilities?.clusterEnabled === true}
      />
      <RebalanceSuggestion
        connectionId={currentConnection?.id}
        mode={placement ? placement.effectiveMode : placementError ? undefined : 'observe'}
        runnable={placement !== undefined && !placementError}
      />
      <FanoutCoverageNotice
        coverage={fanoutCoverage?.find((c) => c.connectionId === currentConnection?.id)}
        error={fanoutCoverageError}
      />

      {/* Header */}
      <div className="flex justify-between items-center">
        <div>
          <h1 className="text-3xl font-bold">Anomaly Detection</h1>
          <p className="text-muted-foreground">Real-time monitoring across all metrics</p>
        </div>
        <DateRangePicker
          value={dateRange}
          onChange={changeDateRange}
          placeholder="Past 24 hours (default)"
        />
      </div>

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="incidents">Incidents</TabsTrigger>
        </TabsList>

        <TabsContent value="incidents" className="mt-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Incidents</CardTitle>
            </CardHeader>
            <CardContent>
              {incidentsError && !incidents ? (
                <QueryErrorState
                  error={incidentsError}
                  fallback={
                    <EmptyState
                      variant="inline"
                      title="Could not load incidents"
                      description={incidentsError.message}
                    />
                  }
                />
              ) : (
                <>
                  {incidentsError && (
                    <div className="mb-3">
                      <IncidentNotice>
                        Could not refresh incidents: {incidentsError.message}. Showing the last list
                        loaded.
                      </IncidentNotice>
                    </div>
                  )}
                  <IncidentList
                    incidents={incidents ?? undefined}
                    loading={incidentsLoading}
                    refreshing={incidentsPlaceholder}
                    limit={INCIDENT_LIST_LIMIT}
                    linkQuery={rangeQuery}
                  />
                </>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="overview" className="mt-4 space-y-6">
          {/* Summary Cards */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-medium text-muted-foreground">
                  Total Anomalies
                </CardTitle>
              </CardHeader>
              <CardContent>
                <div className="text-3xl font-bold">{summary?.totalEvents ?? 0}</div>
                <p className="text-xs text-muted-foreground mt-1">in selected time range</p>
              </CardContent>
            </Card>

            <Card className={summary?.bySeverity?.critical ? 'border-destructive/50' : ''}>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-medium text-muted-foreground flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 text-destructive" />
                  Critical
                </CardTitle>
              </CardHeader>
              <CardContent>
                <div className="text-3xl font-bold text-destructive">
                  {summary?.bySeverity?.critical ?? 0}
                </div>
                <p className="text-xs text-muted-foreground mt-1">require attention</p>
              </CardContent>
            </Card>

            <Card className={summary?.bySeverity?.warning ? 'border-yellow-500/50' : ''}>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-medium text-muted-foreground flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 text-yellow-500" />
                  Warnings
                </CardTitle>
              </CardHeader>
              <CardContent>
                <div className="text-3xl font-bold text-yellow-500">
                  {summary?.bySeverity?.warning ?? 0}
                </div>
                <p className="text-xs text-muted-foreground mt-1">above normal</p>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-medium text-muted-foreground flex items-center gap-2">
                  <Activity className="w-4 h-4" />
                  Correlated Events
                </CardTitle>
              </CardHeader>
              <CardContent>
                <div className="text-3xl font-bold">{summary?.totalGroups ?? 0}</div>
                <p className="text-xs text-muted-foreground mt-1">pattern groups</p>
              </CardContent>
            </Card>
          </div>

          <ReplicationDivergencePanel
            replicas={replicationDivergence ?? undefined}
            error={replicationDivergenceError}
          />

          {/* Charts Row */}
          <div className="grid md:grid-cols-2 gap-4">
            {/* Timeline Chart */}
            <Card>
              <CardHeader>
                <CardTitle className="text-lg">Anomaly Timeline</CardTitle>
              </CardHeader>
              <CardContent>
                {timelineData.length > 0 ? (
                  <ResponsiveContainer width="100%" height={200}>
                    <AreaChart data={timelineData}>
                      <CartesianGrid strokeDasharray="3 3" className="stroke-muted" />
                      <XAxis dataKey="time" tick={{ fontSize: 10 }} />
                      <YAxis tick={{ fontSize: 10 }} />
                      <Tooltip />
                      <Area
                        type="monotone"
                        dataKey="critical"
                        stackId="1"
                        stroke="var(--destructive)"
                        fill="var(--destructive)"
                        fillOpacity={0.6}
                      />
                      <Area
                        type="monotone"
                        dataKey="warning"
                        stackId="1"
                        stroke="var(--chart-warning)"
                        fill="var(--chart-warning)"
                        fillOpacity={0.6}
                      />
                      <Area
                        type="monotone"
                        dataKey="info"
                        stackId="1"
                        stroke="var(--chart-info)"
                        fill="var(--chart-info)"
                        fillOpacity={0.6}
                      />
                    </AreaChart>
                  </ResponsiveContainer>
                ) : (
                  <div className="h-[200px] flex items-center justify-center text-muted-foreground">
                    No anomalies detected in time range
                  </div>
                )}
              </CardContent>
            </Card>

            {/* Metrics Breakdown */}
            <Card>
              <CardHeader>
                <CardTitle className="text-lg">By Metric Type</CardTitle>
              </CardHeader>
              <CardContent>
                {metricsData.length > 0 ? (
                  <ResponsiveContainer width="100%" height={200}>
                    <BarChart data={metricsData} layout="vertical">
                      <CartesianGrid strokeDasharray="3 3" className="stroke-muted" />
                      <XAxis type="number" tick={{ fontSize: 10 }} />
                      <YAxis type="category" dataKey="metric" tick={{ fontSize: 10 }} width={80} />
                      <Tooltip />
                      <Bar dataKey="count" fill="var(--primary)" radius={[0, 4, 4, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                ) : (
                  <div className="h-[200px] flex items-center justify-center text-muted-foreground">
                    No metric data available
                  </div>
                )}
              </CardContent>
            </Card>
          </div>

          {/* Correlated Anomaly Groups */}
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Correlated Events & Diagnoses</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              {groups?.length ? (
                groups.map((group) => {
                  const isExpanded = expandedGroups.has(group.correlationId);
                  const config = SEVERITY_CONFIG[group.severity];
                  const patternConfig = PATTERN_CONFIG[group.pattern] || PATTERN_CONFIG.unknown;
                  const PatternIcon = patternConfig.icon;

                  return (
                    <div
                      key={group.correlationId}
                      className={`border rounded-lg overflow-hidden ${config.border}`}
                    >
                      {/* Header */}
                      <div
                        className={`p-4 cursor-pointer hover:bg-muted/50 transition-colors ${config.bg}`}
                        onClick={() => toggleGroup(group.correlationId)}
                      >
                        <div className="flex items-start justify-between">
                          <div className="flex items-center gap-3">
                            <div className={`p-2 rounded-lg ${config.bg}`}>
                              <PatternIcon className={`w-5 h-5 ${config.color}`} />
                            </div>
                            <div>
                              <div className="flex items-center gap-2">
                                <h3 className="font-semibold">{patternConfig.label}</h3>
                                <span
                                  className={`px-2 py-0.5 rounded text-xs font-medium ${config.bg} ${config.color}`}
                                >
                                  {group.severity.toUpperCase()}
                                </span>
                              </div>
                              <p className="text-sm text-muted-foreground">
                                {formatTime(group.timestamp)} · {formatRelatedCount(group)} related
                                anomalies
                              </p>
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            {isExpanded ? (
                              <ChevronDown className="w-5 h-5" />
                            ) : (
                              <ChevronRight className="w-5 h-5" />
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Expanded Content */}
                      {isExpanded && (
                        <div className="border-t p-4 space-y-4">
                          {/* Diagnosis */}
                          <div>
                            <h4 className="text-sm font-semibold mb-2">Diagnosis</h4>
                            <p className="text-sm text-muted-foreground">{group.diagnosis}</p>
                          </div>

                          <GroupIncidentLink group={group} />

                          {/* Related Anomalies */}
                          <div>
                            <h4 className="text-sm font-semibold mb-2">Affected Metrics</h4>
                            <div className="grid gap-2">
                              {group.anomalies.map((anomaly) => (
                                <div
                                  key={anomaly.id}
                                  className="flex items-center justify-between p-2 bg-muted/30 rounded text-sm"
                                >
                                  <div className="flex items-center gap-2">
                                    {anomaly.anomalyType === 'spike' ? (
                                      <TrendingUp className="w-4 h-4 text-destructive" />
                                    ) : (
                                      <TrendingDown className="w-4 h-4 text-primary" />
                                    )}
                                    <span className="font-medium">
                                      {metricLabel(anomaly.metricType)}
                                    </span>
                                    {anomaly.node && (
                                      <NodeLink
                                        node={anomaly.node}
                                        connectionId={anomaly.connectionId}
                                      />
                                    )}
                                  </div>
                                  <div className="flex items-center gap-4 text-muted-foreground">
                                    <span>
                                      {formatValue(anomaly.value, anomaly.metricType)}
                                      <span className="text-xs ml-1">
                                        ({anomaly.zScore > 0 ? '+' : ''}
                                        {anomaly.zScore.toFixed(1)}σ)
                                      </span>
                                    </span>
                                    <span className="text-xs">
                                      baseline: {formatValue(anomaly.baseline, anomaly.metricType)}
                                    </span>
                                    {canCaptureNext(anomaly) && (
                                      <Button
                                        size="sm"
                                        variant="ghost"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          openCaptureModal(anomaly, 'group');
                                        }}
                                      >
                                        Capture next
                                      </Button>
                                    )}
                                    <ThresholdsLink event={anomaly} />
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>

                          {/* Recommendations */}
                          <div>
                            <h4 className="text-sm font-semibold mb-2">Recommendations</h4>
                            <ul className="space-y-1">
                              {group.recommendations.map((rec, i) => (
                                <li key={i} className="flex items-start gap-2 text-sm">
                                  <span className="text-primary mt-0.5">•</span>
                                  <span className="text-muted-foreground">{rec}</span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })
              ) : (
                <EmptyState
                  variant="inline"
                  icon={Activity}
                  title="No correlated anomalies detected"
                  description="Events will appear here when patterns are identified"
                />
              )}
            </CardContent>
          </Card>

          {/* Recent Individual Anomalies */}
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Recent Anomaly Events</CardTitle>
            </CardHeader>
            <CardContent>
              {events?.length ? (
                <div className="space-y-2 max-h-[400px] overflow-y-auto">
                  {events.slice(0, 50).map((event) => {
                    const config = SEVERITY_CONFIG[event.severity];
                    const SeverityIcon = config.icon;

                    return (
                      <div
                        key={event.id}
                        className={`flex items-center justify-between p-3 rounded-lg border ${config.border} ${config.bg}`}
                      >
                        <div className="flex items-center gap-3">
                          <SeverityIcon className={`w-4 h-4 ${config.color}`} />
                          <div>
                            <p className="text-sm font-medium">{event.message}</p>
                            <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                              {formatTime(event.timestamp)}
                              {event.node && (
                                <NodeLink node={event.node} connectionId={event.connectionId} />
                              )}
                              <FleetEpisodeBadge event={event} />
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center gap-3">
                          <div className="text-right">
                            <p className="text-sm font-mono">
                              {formatValue(event.value, event.metricType)}
                            </p>
                            <p className="text-xs text-muted-foreground">
                              {event.zScore > 0 ? '+' : ''}
                              {event.zScore.toFixed(1)}σ from baseline
                            </p>
                          </div>
                          {canCaptureNext(event) && (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => openCaptureModal(event, 'event')}
                            >
                              Capture next
                            </Button>
                          )}
                          <ThresholdsLink event={event} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <EmptyState
                  variant="inline"
                  icon={Info}
                  title="No anomalies detected"
                  description="System is operating within normal parameters"
                />
              )}
            </CardContent>
          </Card>

          {/* Buffer Stats (Debug) */}
          {buffers && buffers.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle className="text-lg">Metric Baselines (Debug)</CardTitle>
              </CardHeader>
              <CardContent>
                <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-4 text-sm">
                  {buffers.map((buffer) => (
                    <div key={buffer.metricType} className="p-2 bg-muted/30 rounded">
                      <p className="font-medium truncate">{metricLabel(buffer.metricType)}</p>
                      <p className="text-muted-foreground">
                        μ: {formatValue(buffer.mean, buffer.metricType)}
                      </p>
                      <p className="text-muted-foreground">
                        σ: {formatValue(buffer.stdDev, buffer.metricType)}
                      </p>
                      <p className={buffer.isReady ? 'text-green-500' : 'text-yellow-500'}>
                        {buffer.isReady ? '● Ready' : '○ Warming up'}
                      </p>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
          )}
        </TabsContent>
      </Tabs>

      <CaptureOnNextModal
        open={captureModalOpen}
        context={captureContext}
        onOpenChange={setCaptureModalOpen}
      />
    </div>
  );
}
