import { fetchApi, fetchApiWithHeaders } from './client';

// Must match the backend SLOT_STATS_FAILED_NODES_HEADER.
const SLOT_STATS_FAILED_NODES_HEADER = 'x-slot-stats-failed-nodes';
import type { DetailedHealthResponse } from '../types/health';
import type {
  HealthResponse,
  InfoResponse,
  SlowLogEntry,
  CommandLogEntry,
  CommandLogType,
  LogSortBy,
  LatencyEvent,
  LatencyHistoryEntry,
  LatencyHistogram,
  MemoryStats,
  ClientInfo,
  AclLogEntry,
  SlotStats,
  ClusterNode,
  StoredAclEntry,
  AuditStats,
  SlowLogPatternAnalysis,
  ScanSkewReport,
  StoredClientSnapshot,
  ClientTimeSeriesPoint,
  ClientAnalyticsStats,
  CommandDistributionParams,
  CommandDistributionResponse,
  IdleConnectionsParams,
  IdleConnectionsResponse,
  BufferAnomaliesParams,
  BufferAnomaliesResponse,
  ActivityTimelineParams,
  ActivityTimelineResponse,
  SpikeDetectionParams,
  SpikeDetectionResponse,
  StoredLatencySnapshot,
  StoredLatencyHistogram,
  StoredMemorySnapshot,
  VectorIndexInfo,
  VectorSearchResult,
  VectorIndexSnapshot,
  TextSearchResult,
  FieldDistribution,
  ProfileResult,
} from '../types/metrics';
import type {
  AnomalyEvent,
  CorrelatedAnomalyGroup,
  AnomalySummary,
  AnomalyBufferStats,
  FanoutCoverage,
  HotShardDetail,
  RebalanceMove,
  RebalanceRun,
  ReplicaDivergenceHistory,
  IncidentTimeline,
  TopologyDisagreementReport,
  TopologyFullCheck,
} from '../types/anomaly';
import type {
  DiscoveredNode,
  NodeStats,
  ClusterSlowlogEntry,
  ClusterClientEntry,
  SlotMigration,
} from '../types/cluster';

export const metricsApi = {
  getHealth: (signal?: AbortSignal) => fetchApi<HealthResponse>('/health', { signal }),
  getDetailedHealth: (signal?: AbortSignal) =>
    fetchApi<DetailedHealthResponse>('/health/detailed', { signal }),
  getInfo: (sectionsOrSignal?: string[] | AbortSignal) => {
    // Handle both (signal) from usePolling and (sections) from direct calls
    if (sectionsOrSignal instanceof AbortSignal) {
      return fetchApi<InfoResponse>('/metrics/info', { signal: sectionsOrSignal });
    }
    const query = sectionsOrSignal ? `?sections=${sectionsOrSignal.join(',')}` : '';
    return fetchApi<InfoResponse>(`/metrics/info${query}`);
  },
  getSlowLog: (count = 50, excludeMonitor = true) => {
    const params = new URLSearchParams({
      count: count.toString(),
      excludeMonitor: excludeMonitor.toString(),
    });
    return fetchApi<SlowLogEntry[]>(`/metrics/slowlog?${params}`);
  },
  // Get stored slow log entries with time filtering from the persistence layer
  getStoredSlowLog: (options?: {
    startTime?: number;
    endTime?: number;
    command?: string;
    clientName?: string;
    minDuration?: number;
    limit?: number;
    offset?: number;
    sortBy?: LogSortBy;
  }) => {
    const params = new URLSearchParams();
    if (options?.startTime) params.set('startTime', options.startTime.toString());
    if (options?.endTime) params.set('endTime', options.endTime.toString());
    if (options?.command) params.set('command', options.command);
    if (options?.clientName) params.set('clientName', options.clientName);
    if (options?.minDuration) params.set('minDuration', options.minDuration.toString());
    if (options?.limit) params.set('limit', options.limit.toString());
    if (options?.offset) params.set('offset', options.offset.toString());
    if (options?.sortBy) params.set('sortBy', options.sortBy);
    const queryString = params.toString();
    return fetchApi<SlowLogEntry[]>(
      `/slowlog-analytics/entries${queryString ? `?${queryString}` : ''}`,
    );
  },
  // Get stored command log entries with time filtering from the persistence layer (Valkey-specific)
  getStoredCommandLog: (options?: {
    startTime?: number;
    endTime?: number;
    command?: string;
    clientName?: string;
    type?: CommandLogType;
    minDuration?: number;
    limit?: number;
    offset?: number;
    sortBy?: LogSortBy;
  }) => {
    const params = new URLSearchParams();
    if (options?.startTime) params.set('startTime', options.startTime.toString());
    if (options?.endTime) params.set('endTime', options.endTime.toString());
    if (options?.command) params.set('command', options.command);
    if (options?.clientName) params.set('clientName', options.clientName);
    if (options?.type) params.set('type', options.type);
    if (options?.minDuration) params.set('minDuration', options.minDuration.toString());
    if (options?.limit) params.set('limit', options.limit.toString());
    if (options?.offset) params.set('offset', options.offset.toString());
    if (options?.sortBy) params.set('sortBy', options.sortBy);
    const queryString = params.toString();
    return fetchApi<CommandLogEntry[]>(
      `/commandlog-analytics/entries${queryString ? `?${queryString}` : ''}`,
    );
  },
  // Get stored command log pattern analysis with time filtering
  getStoredCommandLogPatternAnalysis: (options?: {
    startTime?: number;
    endTime?: number;
    type?: CommandLogType;
    limit?: number;
  }) => {
    const params = new URLSearchParams();
    if (options?.startTime) params.set('startTime', options.startTime.toString());
    if (options?.endTime) params.set('endTime', options.endTime.toString());
    if (options?.type) params.set('type', options.type);
    if (options?.limit) params.set('limit', options.limit.toString());
    const queryString = params.toString();
    return fetchApi<SlowLogPatternAnalysis>(
      `/commandlog-analytics/patterns${queryString ? `?${queryString}` : ''}`,
    );
  },
  // SCAN large-reply / hash-skew advisory over stored large-reply entries
  getScanSkewAnalysis: (options?: { startTime?: number; endTime?: number; limit?: number }) => {
    const params = new URLSearchParams();
    if (options?.startTime) params.set('startTime', options.startTime.toString());
    if (options?.endTime) params.set('endTime', options.endTime.toString());
    if (options?.limit) params.set('limit', options.limit.toString());
    const queryString = params.toString();
    return fetchApi<ScanSkewReport>(
      `/commandlog-analytics/scan-skew${queryString ? `?${queryString}` : ''}`,
    );
  },
  getSlowLogPatternAnalysis: (count?: number) => {
    const params = count ? `?count=${count}` : '';
    return fetchApi<SlowLogPatternAnalysis>(`/metrics/slowlog/patterns${params}`);
  },
  getCommandLog: (count = 50, type?: CommandLogType) => {
    const query = type ? `?count=${count}&type=${type}` : `?count=${count}`;
    return fetchApi<CommandLogEntry[]>(`/metrics/commandlog${query}`);
  },
  getCommandLogPatternAnalysis: (count?: number, type?: CommandLogType) => {
    const params = new URLSearchParams();
    if (count) params.set('count', count.toString());
    if (type) params.set('type', type);
    const queryString = params.toString();
    return fetchApi<SlowLogPatternAnalysis>(
      `/metrics/commandlog/patterns${queryString ? `?${queryString}` : ''}`,
    );
  },
  getLatencyLatest: () => fetchApi<LatencyEvent[]>('/metrics/latency/latest'),
  getLatencyHistory: (eventName: string) =>
    fetchApi<LatencyHistoryEntry[]>(`/metrics/latency/history/${eventName}`),
  getLatencyHistogram: (commands?: string[]) => {
    const query = commands?.length ? `?commands=${commands.join(',')}` : '';
    return fetchApi<Record<string, LatencyHistogram>>(`/metrics/latency/histogram${query}`);
  },
  getMemoryStats: () => fetchApi<MemoryStats>('/metrics/memory/stats'),
  getStoredLatencySnapshots: (options?: {
    startTime?: number;
    endTime?: number;
    limit?: number;
    offset?: number;
  }) => {
    const params = new URLSearchParams();
    if (options?.startTime !== undefined) params.set('startTime', options.startTime.toString());
    if (options?.endTime !== undefined) params.set('endTime', options.endTime.toString());
    if (options?.limit !== undefined) params.set('limit', options.limit.toString());
    if (options?.offset !== undefined) params.set('offset', options.offset.toString());
    const queryString = params.toString();
    return fetchApi<StoredLatencySnapshot[]>(
      `/latency-analytics/snapshots${queryString ? `?${queryString}` : ''}`,
    );
  },
  getStoredLatencyHistograms: (options?: {
    startTime?: number;
    endTime?: number;
    limit?: number;
  }) => {
    const params = new URLSearchParams();
    if (options?.startTime !== undefined) params.set('startTime', options.startTime.toString());
    if (options?.endTime !== undefined) params.set('endTime', options.endTime.toString());
    if (options?.limit !== undefined) params.set('limit', options.limit.toString());
    const queryString = params.toString();
    return fetchApi<StoredLatencyHistogram[]>(
      `/latency-analytics/histograms${queryString ? `?${queryString}` : ''}`,
    );
  },
  getStoredMemorySnapshots: (options?: {
    startTime?: number;
    endTime?: number;
    limit?: number;
    offset?: number;
  }) => {
    const params = new URLSearchParams();
    if (options?.startTime !== undefined) params.set('startTime', options.startTime.toString());
    if (options?.endTime !== undefined) params.set('endTime', options.endTime.toString());
    if (options?.limit !== undefined) params.set('limit', options.limit.toString());
    if (options?.offset !== undefined) params.set('offset', options.offset.toString());
    const queryString = params.toString();
    return fetchApi<StoredMemorySnapshot[]>(
      `/memory-analytics/snapshots${queryString ? `?${queryString}` : ''}`,
    );
  },
  getClients: () => fetchApi<ClientInfo[]>('/metrics/clients'),
  getAclLog: (count = 50) => fetchApi<AclLogEntry[]>(`/metrics/acl/log?count=${count}`),

  // Cluster endpoints
  getClusterInfo: () => fetchApi<Record<string, string>>('/metrics/cluster/info'),
  getClusterNodes: () => fetchApi<ClusterNode[]>('/metrics/cluster/nodes'),
  /** `failedNodes` lists the primaries that did not answer for all their slots; those slots are missing from `stats`. */
  getSlotStats: async (orderBy: 'key-count' | 'cpu-usec' = 'key-count', limit = 100) => {
    const { data, headers } = await fetchApiWithHeaders<SlotStats>(
      `/metrics/cluster/slot-stats?orderBy=${orderBy}&limit=${limit}`,
    );
    const failedNodes = headers.get(SLOT_STATS_FAILED_NODES_HEADER)?.split(',').filter(Boolean) ?? [];
    return { stats: data, failedNodes };
  },

  // New cluster monitoring endpoints
  discoverClusterNodes: (signal?: AbortSignal) =>
    fetchApi<DiscoveredNode[]>('/metrics/cluster/nodes/discover', { signal }),
  getClusterNodeStats: (signal?: AbortSignal) =>
    fetchApi<NodeStats[]>('/metrics/cluster/node-stats', { signal }),
  getClusterSlowlog: (limit = 100, signal?: AbortSignal) =>
    fetchApi<ClusterSlowlogEntry[]>(`/metrics/cluster/slowlog?limit=${limit}`, { signal }),
  getClusterClients: (signal?: AbortSignal) =>
    fetchApi<ClusterClientEntry[]>('/metrics/cluster/clients', { signal }),
  getSlotMigrations: (signal?: AbortSignal) =>
    fetchApi<SlotMigration[]>('/metrics/cluster/migrations', { signal }),
  getNodeInfo: (nodeId: string, signal?: AbortSignal) =>
    fetchApi<Record<string, unknown>>(`/metrics/cluster/nodes/${nodeId}/info`, { signal }),

  getDbSize: () => fetchApi<{ size: number }>('/metrics/dbsize'),
  getRole: () =>
    fetchApi<{ role: string; replicationOffset?: number; replicas?: unknown[] }>('/metrics/role'),
  getLatencyDoctor: () => fetchApi<{ report: string }>('/metrics/latency/doctor'),
  getMemoryDoctor: () => fetchApi<{ report: string }>('/metrics/memory/doctor'),

  // Audit Trail
  getAuditEntries: (params?: {
    username?: string;
    reason?: string;
    startTime?: number;
    endTime?: number;
    limit?: number;
    offset?: number;
  }) => {
    const query = new URLSearchParams();
    if (params?.username) query.set('username', params.username);
    if (params?.reason) query.set('reason', params.reason);
    if (params?.startTime) query.set('startTime', params.startTime.toString());
    if (params?.endTime) query.set('endTime', params.endTime.toString());
    if (params?.limit) query.set('limit', params.limit.toString());
    if (params?.offset) query.set('offset', params.offset.toString());
    const queryString = query.toString();
    return fetchApi<StoredAclEntry[]>(`/audit/entries${queryString ? `?${queryString}` : ''}`);
  },
  getAuditStats: (startTime?: number, endTime?: number) => {
    const query = new URLSearchParams();
    if (startTime) query.set('startTime', startTime.toString());
    if (endTime) query.set('endTime', endTime.toString());
    const queryString = query.toString();
    return fetchApi<AuditStats>(`/audit/stats${queryString ? `?${queryString}` : ''}`);
  },
  getAuditFailedAuth: (startTime?: number, endTime?: number, limit = 100, offset = 0) => {
    const query = new URLSearchParams();
    if (startTime) query.set('startTime', startTime.toString());
    if (endTime) query.set('endTime', endTime.toString());
    query.set('limit', limit.toString());
    query.set('offset', offset.toString());
    return fetchApi<StoredAclEntry[]>(`/audit/failed-auth?${query.toString()}`);
  },
  getAuditByUser: (
    username: string,
    startTime?: number,
    endTime?: number,
    limit = 100,
    offset = 0,
  ) => {
    const query = new URLSearchParams({ username });
    if (startTime) query.set('startTime', startTime.toString());
    if (endTime) query.set('endTime', endTime.toString());
    query.set('limit', limit.toString());
    query.set('offset', offset.toString());
    return fetchApi<StoredAclEntry[]>(`/audit/by-user?${query.toString()}`);
  },

  getClientTimeSeries: (startTime: number, endTime: number, bucketSize?: number) => {
    const params = new URLSearchParams({
      startTime: startTime.toString(),
      endTime: endTime.toString(),
      ...(bucketSize && { bucketSize: bucketSize.toString() }),
    });
    return fetchApi<ClientTimeSeriesPoint[]>(`/client-analytics/timeseries?${params}`);
  },
  getClientAnalyticsStats: (startTime?: number, endTime?: number) => {
    const params = new URLSearchParams();
    if (startTime) params.append('startTime', startTime.toString());
    if (endTime) params.append('endTime', endTime.toString());
    const queryString = params.toString();
    return fetchApi<ClientAnalyticsStats>(
      `/client-analytics/stats${queryString ? `?${queryString}` : ''}`,
    );
  },
  getClientConnectionHistory: (
    identifier: { name?: string; user?: string; addr?: string },
    startTime?: number,
    endTime?: number,
  ) => {
    const params = new URLSearchParams();
    if (identifier.name) params.append('name', identifier.name);
    if (identifier.user) params.append('user', identifier.user);
    if (identifier.addr) params.append('addr', identifier.addr);
    if (startTime) params.append('startTime', startTime.toString());
    if (endTime) params.append('endTime', endTime.toString());
    return fetchApi<StoredClientSnapshot[]>(`/client-analytics/history?${params}`);
  },

  // Advanced Analytics
  getCommandDistribution: (params?: CommandDistributionParams) => {
    const query = new URLSearchParams();
    if (params?.startTime) query.append('startTime', params.startTime.toString());
    if (params?.endTime) query.append('endTime', params.endTime.toString());
    if (params?.groupBy) query.append('groupBy', params.groupBy);
    const queryString = query.toString();
    return fetchApi<CommandDistributionResponse>(
      `/client-analytics/command-distribution${queryString ? `?${queryString}` : ''}`,
    );
  },

  getIdleConnections: (params?: IdleConnectionsParams) => {
    const query = new URLSearchParams();
    if (params?.idleThresholdSeconds)
      query.append('idleThresholdSeconds', params.idleThresholdSeconds.toString());
    if (params?.minOccurrences) query.append('minOccurrences', params.minOccurrences.toString());
    const queryString = query.toString();
    return fetchApi<IdleConnectionsResponse>(
      `/client-analytics/idle-connections${queryString ? `?${queryString}` : ''}`,
    );
  },

  getBufferAnomalies: (params?: BufferAnomaliesParams) => {
    const query = new URLSearchParams();
    if (params?.startTime) query.append('startTime', params.startTime.toString());
    if (params?.endTime) query.append('endTime', params.endTime.toString());
    if (params?.qbufThreshold) query.append('qbufThreshold', params.qbufThreshold.toString());
    if (params?.omemThreshold) query.append('omemThreshold', params.omemThreshold.toString());
    const queryString = query.toString();
    return fetchApi<BufferAnomaliesResponse>(
      `/client-analytics/buffer-anomalies${queryString ? `?${queryString}` : ''}`,
    );
  },

  getActivityTimeline: (params?: ActivityTimelineParams) => {
    const query = new URLSearchParams();
    if (params?.startTime) query.append('startTime', params.startTime.toString());
    if (params?.endTime) query.append('endTime', params.endTime.toString());
    if (params?.bucketSizeMinutes)
      query.append('bucketSizeMinutes', params.bucketSizeMinutes.toString());
    if (params?.client) query.append('client', params.client);
    const queryString = query.toString();
    return fetchApi<ActivityTimelineResponse>(
      `/client-analytics/activity-timeline${queryString ? `?${queryString}` : ''}`,
    );
  },

  detectSpikes: (params?: SpikeDetectionParams) => {
    const query = new URLSearchParams();
    if (params?.startTime) query.append('startTime', params.startTime.toString());
    if (params?.endTime) query.append('endTime', params.endTime.toString());
    if (params?.sensitivityMultiplier)
      query.append('sensitivityMultiplier', params.sensitivityMultiplier.toString());
    const queryString = query.toString();
    return fetchApi<SpikeDetectionResponse>(
      `/client-analytics/spike-detection${queryString ? `?${queryString}` : ''}`,
    );
  },

  // Anomaly Detection
  getAnomalyEvents: (params?: {
    limit?: number;
    metricType?: string;
    startTime?: number;
    endTime?: number;
    activeOnly?: boolean;
    includeFleetMembers?: boolean;
    fleetEpisodeId?: string;
  }) => {
    const query = new URLSearchParams();
    if (params?.limit) query.append('limit', params.limit.toString());
    if (params?.metricType) query.append('metricType', params.metricType);
    if (params?.includeFleetMembers) query.append('includeFleetMembers', 'true');
    if (params?.fleetEpisodeId) query.append('fleetEpisodeId', params.fleetEpisodeId);
    if (params?.startTime) query.append('startTime', params.startTime.toString());
    if (params?.endTime) query.append('endTime', params.endTime.toString());
    // Request open incidents of any age (bypasses the server's default 24h
    // window) — used by the data-loss banner so an old unresolved incident is
    // never hidden.
    if (params?.activeOnly) query.append('activeOnly', 'true');
    const queryString = query.toString();
    return fetchApi<AnomalyEvent[]>(`/anomaly/events${queryString ? `?${queryString}` : ''}`);
  },

  getFleetEpisodeMembers: (episodeId: string) =>
    fetchApi<AnomalyEvent[]>(`/anomaly/fleet-episodes/${encodeURIComponent(episodeId)}/members`),

  getAnomalyGroups: (params?: {
    limit?: number;
    pattern?: string;
    startTime?: number;
    endTime?: number;
  }) => {
    const query = new URLSearchParams();
    if (params?.limit) query.append('limit', params.limit.toString());
    if (params?.pattern) query.append('pattern', params.pattern);
    if (params?.startTime) query.append('startTime', params.startTime.toString());
    if (params?.endTime) query.append('endTime', params.endTime.toString());
    const queryString = query.toString();
    return fetchApi<CorrelatedAnomalyGroup[]>(
      `/anomaly/groups${queryString ? `?${queryString}` : ''}`,
    );
  },

  getAnomalySummary: (params?: { startTime?: number; endTime?: number }) => {
    const query = new URLSearchParams();
    if (params?.startTime) query.append('startTime', params.startTime.toString());
    if (params?.endTime) query.append('endTime', params.endTime.toString());
    const queryString = query.toString();
    return fetchApi<AnomalySummary>(`/anomaly/summary${queryString ? `?${queryString}` : ''}`);
  },

  getAnomalyBuffers: () => fetchApi<AnomalyBufferStats[]>('/anomaly/buffers'),

  // Scoped to the current connection by the connection header.
  getAnomalyCoverage: () => fetchApi<FanoutCoverage[]>('/anomaly/coverage'),

  getTopologyDivergence: () => fetchApi<import('../types/metrics').TopologyDivergenceReport>('/anomaly/topology-divergence'),

  getHotShards: () => fetchApi<HotShardDetail[]>('/anomaly/hot-shards'),

  getTopologyDisagreements: (connectionId: string, signal?: AbortSignal) =>
    fetchApi<TopologyDisagreementReport>('/anomaly/topology-disagreements', {
      signal,
      headers: { 'x-connection-id': connectionId },
    }),

  startTopologyFullCheck: (connectionId: string) =>
    fetchApi<TopologyFullCheck>('/anomaly/topology-disagreements/full-check', {
      method: 'POST',
      headers: { 'x-connection-id': connectionId },
    }),

  runRebalance: (shardId: string, moves: Array<Pick<RebalanceMove, 'targetShardId' | 'ranges'>>) =>
    fetchApi<RebalanceRun>(`/anomaly/hot-shards/${encodeURIComponent(shardId)}/rebalance`, {
      method: 'POST',
      body: JSON.stringify({ moves }),
    }),

  getRebalanceRuns: () => fetchApi<RebalanceRun[]>('/anomaly/slot-rebalance'),

  getRebalanceRunHistory: () => fetchApi<RebalanceRun[]>('/anomaly/slot-rebalance?history=true'),

  cancelRebalance: (sourceShardId: string) =>
    fetchApi<RebalanceRun>('/anomaly/slot-rebalance/cancel', {
      method: 'POST',
      body: JSON.stringify({ sourceShardId }),
    }),

  getReplicationDivergence: (params?: { startTime?: number; endTime?: number }) => {
    const query = new URLSearchParams();
    if (params?.startTime) query.append('startTime', params.startTime.toString());
    if (params?.endTime) query.append('endTime', params.endTime.toString());
    const queryString = query.toString();
    return fetchApi<ReplicaDivergenceHistory[]>(
      `/anomaly/replication-divergence${queryString ? `?${queryString}` : ''}`,
    );
  },

  getIncidents: (
    params?: { limit?: number; startTime?: number; endTime?: number },
    signal?: AbortSignal,
  ) => {
    const query = new URLSearchParams();
    if (params?.limit !== undefined) query.append('limit', params.limit.toString());
    if (params?.startTime !== undefined) query.append('startTime', params.startTime.toString());
    if (params?.endTime !== undefined) query.append('endTime', params.endTime.toString());
    const queryString = query.toString();
    return fetchApi<IncidentTimeline[]>(
      `/anomaly/incidents${queryString ? `?${queryString}` : ''}`,
      { signal },
    );
  },

  getIncident: (incidentId: string, startTime?: number, signal?: AbortSignal) => {
    const query = startTime !== undefined ? `?startTime=${startTime}` : '';
    return fetchApi<IncidentTimeline>(
      `/anomaly/incidents/${encodeURIComponent(incidentId)}${query}`,
      { signal },
    );
  },

  findIncidentByEvent: (anomalyId: string, at: number, signal?: AbortSignal) =>
    fetchApi<{ incidentId: string | null }>(
      `/anomaly/incidents/by-event/${encodeURIComponent(anomalyId)}?at=${at}`,
      { signal },
    ),

  resolveAnomalyEvent: (id: string) =>
    fetchApi<{ success: boolean }>(`/anomaly/events/${encodeURIComponent(id)}/resolve`, {
      method: 'POST',
    }),

  // Vector Search
  getVectorIndexList: (signal?: AbortSignal) =>
    fetchApi<{ indexes: string[] }>('/vector-search/indexes', { signal }),
  getVectorIndexInfo: (name: string) =>
    fetchApi<VectorIndexInfo>(`/vector-search/indexes/${encodeURIComponent(name)}`),
  vectorSearch: (
    indexName: string,
    params: { sourceKey: string; vectorField: string; k?: number; filter?: string },
  ) =>
    fetchApi<{
      results: VectorSearchResult[];
      query: { sourceKey: string; vectorField: string; k: number; filter?: string };
    }>(`/vector-search/indexes/${encodeURIComponent(indexName)}/search`, {
      method: 'POST',
      body: JSON.stringify(params),
    }),
  getVectorIndexSnapshots: (name: string, hours?: number, signal?: AbortSignal) => {
    const q = new URLSearchParams();
    if (hours) q.set('hours', hours.toString());
    const qs = q.toString();
    return fetchApi<{ snapshots: VectorIndexSnapshot[] }>(
      `/vector-search/indexes/${encodeURIComponent(name)}/snapshots${qs ? `?${qs}` : ''}`,
      { signal },
    );
  },
  textSearch: (indexName: string, params: { query: string; offset?: number; limit?: number }) =>
    fetchApi<TextSearchResult>(
      `/vector-search/indexes/${encodeURIComponent(indexName)}/text-search`,
      { method: 'POST', body: JSON.stringify(params) },
    ),
  getTagValues: (indexName: string, fieldName: string) =>
    fetchApi<{ values: string[] }>(
      `/vector-search/indexes/${encodeURIComponent(indexName)}/fields/${encodeURIComponent(fieldName)}/tagvals`,
    ),
  getFieldDistribution: (indexName: string, fieldName: string, fieldType: string) =>
    fetchApi<FieldDistribution>(
      `/vector-search/indexes/${encodeURIComponent(indexName)}/fields/${encodeURIComponent(fieldName)}/distribution?type=${fieldType}`,
    ),
  getSearchConfig: () => fetchApi<{ config: Record<string, string> }>('/vector-search/config'),
  profileSearch: (indexName: string, params: { query: string; limited?: boolean }) =>
    fetchApi<ProfileResult>(`/vector-search/indexes/${encodeURIComponent(indexName)}/profile`, {
      method: 'POST',
      body: JSON.stringify(params),
    }),
  sampleIndexKeys: (indexName: string, params?: { cursor?: string; limit?: number }) => {
    const q = new URLSearchParams();
    if (params?.cursor) q.set('cursor', params.cursor);
    if (params?.limit) q.set('limit', params.limit.toString());
    const qs = q.toString();
    return fetchApi<{
      keys: Array<{ key: string; fields: Record<string, string> }>;
      cursor: string;
    }>(`/vector-search/indexes/${encodeURIComponent(indexName)}/keys${qs ? `?${qs}` : ''}`);
  },
};
