// Which signal produced a primary's CPU reading, best first: Valkey 9.1's active time of
// the main thread, main-thread CPU time, whole-process CPU time. `none` when I/O threads
// are on and the server has no active-time field, so CPU time reads near 100% while the
// node still has room.
export type ScaleCpuSource = 'active_time' | 'main_thread' | 'process' | 'none';

export const SCALE_CPU_SOURCE_LABELS: Record<ScaleCpuSource, string> = {
  active_time: 'Main thread active time',
  main_thread: 'Main thread CPU time',
  process: 'Process CPU time',
  none: 'None',
};

// Out adds shards. In removes one shard, and only when the cluster's scale-in setting is on.
export type ScaleDirection = 'out' | 'in';

export const SCALE_DIRECTIONS: readonly ScaleDirection[] = ['out', 'in'];

export type ScaleRule = 'cpu' | 'memory' | 'memory_forecast';

export const SCALE_RULE_LABELS: Record<ScaleRule, string> = {
  cpu: 'CPU',
  memory: 'Memory',
  memory_forecast: 'Memory forecast',
};

export type ScaleState =
  | 'not_supported'
  | 'collecting'
  | 'ok'
  | 'rebalance_first'
  | 'key_level'
  | 'recommended';

export type ScaleNotSupportedReason =
  | 'not_connected'
  | 'not_cluster'
  | 'not_cluster_wide'
  | 'not_dialed'
  | 'serverless'
  | 'disabled'
  | 'no_primaries';

export const SCALE_NOT_SUPPORTED_TEXT: Record<ScaleNotSupportedReason, string> = {
  not_connected: 'BetterDB is not connected to this database.',
  not_cluster: 'This is not a cluster. There is no shard count to change.',
  not_cluster_wide:
    'This connection does not read the whole cluster. Open the seed connection of the cluster, or register the cluster with one connection.',
  not_dialed:
    'BetterDB cannot connect to the cluster nodes directly from this connection, so it cannot read every primary.',
  serverless: 'ElastiCache Serverless hides its shards, so there is no shard count to recommend.',
  disabled: 'Scaling recommendations are turned off for this cluster.',
  no_primaries: 'No primary of this cluster owns slots.',
};

// One row per slot-owning primary per collector tick. Every row of a tick has the same
// timestamp and the same primaryCount, the number of slot-owning primaries discovery
// listed at that tick, so a tick with a primary missing is known to be incomplete.
export interface ClusterNodeLoadSample {
  clusterId: string;
  nodeId: string;
  shardId: string;
  address: string;
  timestamp: number;
  primaryCount: number;
  // Fraction of one core, 0 to 1, since the previous tick. Null when the source is
  // `none`, or there was no earlier reading to compare with.
  cpuBusy: number | null;
  cpuSource: ScaleCpuSource;
  // Null when INFO had no readable used_memory. That is not an empty primary.
  usedMemory: number | null;
  // 0 means no limit is set.
  maxmemory: number;
  maxmemoryPolicy: string;
  evictedPerSec: number | null;
  opsPerSec: number;
  connectedClients: number;
  ioThreadsActive: boolean;
  eventLoopBusy: number | null;
  // Command CPU on the primary's slots, from the shard load. Null without per-slot stats.
  slotCpuUsecPerSec: number | null;
  // Share of that slot CPU that sat on pinned slots during this minute. Null when this
  // minute has no per-slot evidence. A later snapshot must not fill it in.
  pinnedSlotShare?: number | null;
  pinnedSlots?: number[];
  slotCount: number;
}

// Cluster totals of one tick, for the memory forecast over several days.
export interface ClusterLoadTotal {
  timestamp: number;
  rows: number;
  primaryCount: number;
  usedMemory: number;
  maxmemory: number;
}

export interface ScaleRecommendationSettings {
  enabled: boolean;
  cpuAvgPercent: number;
  cpuMaxPercent: number;
  cpuMaxAvgFloorPercent: number;
  memoryAvgPercent: number;
  memoryMaxPercent: number;
  memoryMaxAvgFloorPercent: number;
  windowMinutes: number;
  targetPercent: number;
  // Null turns the memory forecast off.
  forecastDays: number | null;
  // Recommend removing one shard when the cluster stays quiet for 14 days.
  scaleIn: boolean;
}

// Google's published Memorystore guidance: scale out at 70% average, or 80% maximum
// with 50% average, for CPU and for memory.
export const DEFAULT_SCALE_RECOMMENDATION_SETTINGS: ScaleRecommendationSettings = {
  enabled: true,
  cpuAvgPercent: 70,
  cpuMaxPercent: 80,
  cpuMaxAvgFloorPercent: 50,
  memoryAvgPercent: 70,
  memoryMaxPercent: 80,
  memoryMaxAvgFloorPercent: 50,
  windowMinutes: 120,
  targetPercent: 50,
  forecastDays: 7,
  scaleIn: false,
};

export interface StoredScaleRecommendationSettings {
  clusterId: string;
  settings: ScaleRecommendationSettings;
  updatedAt: number;
}

export interface ScaleRuleMeasure {
  // Mean over the covered minutes of the window of the cluster average, and of the
  // busiest primary.
  avg: number | null;
  max: number | null;
  // Share of the covered minutes that were over the line.
  overShare: number | null;
  coveredMinutes: number;
}

export interface ScaleCpuRead extends ScaleRuleMeasure {
  ran: boolean;
  notRunReason: 'io_threads' | 'few_sources' | null;
  fired: boolean;
  // Fired only because one primary was high, with the cluster average under the line.
  viaMaxOnly: boolean;
}

export interface ScaleMemoryForecast {
  fired: boolean;
  spanHours: number;
  bytesPerDay: number;
  totalMaxmemory: number;
  // When the straight line reaches the total maxmemory; null when it does not grow.
  reachesLimitAt: number | null;
  // The fitted total at the end of the horizon, as a share of the total maxmemory.
  projectedShare: number;
}

export interface ScaleMemoryRead extends ScaleRuleMeasure {
  applies: boolean;
  leftOutReason: 'eviction_policy' | 'no_maxmemory' | null;
  fired: boolean;
  forecast: ScaleMemoryForecast | null;
}

export type ScaleNote =
  | 'uneven_load'
  | 'hot_key_unchecked'
  | 'memory_left_out'
  | 'cpu_left_out'
  | 'cap_applied'
  | 'slot_stats_off'
  | 'hot_key_present';

export interface ScalePrimaryRead {
  nodeId: string;
  shardId: string;
  address: string;
  // Mean over the covered minutes of the window.
  cpuBusy: number | null;
  // Whether the latest complete minute contributed a reading for this primary.
  latestCpuMeasured?: boolean;
  cpuSource: ScaleCpuSource;
  memoryShare: number | null;
  // Null when the primary's used_memory could not be read.
  usedMemory: number | null;
  maxmemory: number;
  maxmemoryPolicy: string;
  ioThreadsActive: boolean;
}

export interface ScaleProjection {
  cpuAvgAfter: number | null;
  memoryAvgAfter: number | null;
  // Command CPU per shard after the change, from per-slot stats, assuming slots are
  // spread evenly by load.
  commandCpuPerShardAfter: number | null;
}

export interface ScaleContext {
  evictedPerSec: number | null;
  opsPerSec: number;
  connectedClients: number;
  eventLoopBusy: number | null;
}

export type ScaleSlotStatsState = 'on' | 'off' | 'unsupported';

export interface ScaleKeyLevel {
  nodeIds: string[];
  slots: number[];
}

// One complete hour of the series, for scale in: the mean over its complete minutes of
// the cluster average and of the busiest primary, for CPU and for memory.
export interface ScaleLoadHour {
  from: number;
  minutes: number;
  cpuMinutes: number;
  memoryMinutes: number;
  cpuAvg: number | null;
  cpuMax: number | null;
  memoryAvg: number | null;
  memoryMax: number | null;
  // The shard count at the first and the last complete minute, and whether it grew or
  // fell in between.
  shardsFirst: number;
  shardsLast: number;
  shardsRose: boolean;
  shardsFell: boolean;
}

// Why one shard fewer is not recommended.
export type ScaleInBlocker =
  | 'memory_storage'
  | 'short_retention'
  | 'no_reading'
  | 'history'
  | 'cpu_unreadable'
  | 'memory_unreadable'
  | 'eviction_policy'
  | 'no_maxmemory'
  | 'floor'
  | 'recent_scale_out'
  | 'recent_scale_in'
  | 'recently_cleared'
  | 'scale_out'
  | 'load'
  | 'projection'
  | 'memory_fit';

// The blockers that mean one shard fewer is no longer safe. An open scale-in
// recommendation clears at once when one of them is present.
export const SCALE_IN_SAFETY_BLOCKERS: readonly ScaleInBlocker[] = [
  'load',
  'projection',
  'memory_fit',
  'eviction_policy',
  'no_maxmemory',
];

export interface ScaleInMeasure {
  // Mean over the covered minutes of the 14 days of the cluster average, and of the
  // busiest primary.
  avg: number | null;
  max: number | null;
  coveredMinutes: number;
  // The hour with the highest cluster average.
  busiestHour: { from: number; avg: number; max: number } | null;
  // The highest busiest-primary value of any hour.
  peakMax: number | null;
}

export interface ScaleInMemoryFit {
  // Every primary is tried as the one to remove; this is the worst case, the primary
  // whose data has the least room on the others.
  nodeId: string;
  address: string;
  usedMemory: number;
  // maxmemory minus used_memory, summed over the other primaries.
  freeOnRest: number;
  // 1.5 times usedMemory.
  needed: number;
  // True when the data of every primary fits on the others.
  fits: boolean;
}

export interface ScaleInRead {
  recommended: boolean;
  blockers: ScaleInBlocker[];
  // One shard fewer than now.
  targetShards: number | null;
  floor: number;
  // Share of the 14 days covered by complete minutes, and the time until the 14 days and
  // each of their days are 80% covered.
  coverage: number;
  readyInMs: number | null;
  // Days of the 14 with less than 80% of their minutes covered.
  shortDays: number;
  // The days of samples this installation keeps, when it is fewer than 14.
  retentionDays: number | null;
  cpu: ScaleInMeasure;
  memory: ScaleInMeasure;
  // The cluster average at the busiest hour, spread over one shard fewer.
  // The busiest primary is its highest hourly value, spread the same way.
  projection: {
    cpuAvgAfter: number | null;
    memoryAvgAfter: number | null;
    cpuMaxAfter: number | null;
    memoryMaxAfter: number | null;
  } | null;
  memoryFit: ScaleInMemoryFit | null;
  // The last time the shard count grew, and fell, within the 14 days.
  lastIncreaseAt: number | null;
  lastDecreaseAt: number | null;
  // A scale-in recommendation cleared because removing a shard was no longer safe; none
  // opens again before this time.
  reopensAt: number | null;
}

export interface ScaleEvaluation {
  clusterId: string;
  evaluatedAt: number;
  state: ScaleState;
  reason: ScaleNotSupportedReason | null;
  readyInMs: number | null;
  coverage: number;
  currentShards: number;
  targetShards: number | null;
  uncappedTarget: number | null;
  rules: ScaleRule[];
  cpu: ScaleCpuRead;
  memory: ScaleMemoryRead;
  keyLevel: ScaleKeyLevel | null;
  // Hot slots found on some primaries while the others are over the line on their own,
  // so the recommendation stands. Null when there are none.
  hotKeys?: ScaleKeyLevel | null;
  rebalanceShardId: string | null;
  notes: ScaleNote[];
  projection: ScaleProjection | null;
  primaries: ScalePrimaryRead[];
  context: ScaleContext | null;
  slotStats: ScaleSlotStatsState;
  // The latest complete minute was over the line of the CPU or memory rule. An open
  // recommendation stays open while minutes keep going over, even before the window
  // fills enough for the rule to hold again.
  latestMinuteOver: boolean;
  // Every listed primary answered at this evaluation's own minute, and a rule could be
  // read in it: every primary has a CPU reading, or the memory rule applies. Only
  // measured minutes move the 24-hour clear clock.
  latestMinuteMeasured: boolean;
  // The time of the latest minute in which every listed primary answered. Opening a
  // recommendation, raising its target or ending its snooze needs a recent one.
  latestCompleteAt: number | null;
  // The slot-owning primaries and their slot counts at the latest complete tick; it
  // changes while slots move, so an unchanged value means the topology is stable.
  topology: string;
  // Whether one shard can be removed. Null when scale in is off or the cluster is not
  // supported.
  scaleIn: ScaleInRead | null;
}

export type ScaleRecommendationStatus = 'open' | 'cleared' | 'acted_on';

export interface ScaleTargetChange {
  at: number;
  from: number | null;
  to: number;
}

export interface ScaleSnooze {
  at: number;
  until: number;
  note: string | null;
  // The target when snoozed. A higher target ends the snooze.
  target: number;
  by: { userId: string; email: string | null } | null;
}

export type ScaleActedOnVerdict = 'pending' | 'improved' | 'no_change' | 'worse' | 'inconclusive';

export interface ScaleWindowAverages {
  cpuAvg: number | null;
  memoryAvg: number | null;
}

export interface ScaleActedOn {
  at: number;
  shardsBefore: number;
  shardsAfter: number;
  before: ScaleWindowAverages;
  topology: string;
  stableSince: number;
  after: (ScaleWindowAverages & { from: number; to: number }) | null;
  verdict: ScaleActedOnVerdict;
  verdictAt: number | null;
  detail: string | null;
}

export type ScaleEvidence = Pick<
  ScaleEvaluation,
  | 'cpu'
  | 'memory'
  | 'notes'
  | 'projection'
  | 'primaries'
  | 'context'
  | 'slotStats'
  | 'hotKeys'
  | 'scaleIn'
>;

export interface ScaleRecommendation {
  id: string;
  clusterId: string;
  direction: ScaleDirection;
  status: ScaleRecommendationStatus;
  openedAt: number;
  updatedAt: number;
  // The last time the evaluation was `recommended`.
  lastRecommendedAt: number;
  // Measured minutes under the line since the condition last held; the record clears
  // at 24 hours. Minutes with no tick, or with a primary missing, do not count.
  quietMs: number;
  // The minute last added to quietMs, so each minute counts once.
  quietCountedAt: number | null;
  // Bumped by every write; a write that read an older revision is refused.
  revision: number;
  // The highest target announced; a raised target is announced only above it.
  highestTarget: number;
  // For scale out, the highest count of slot-owning primaries seen while open. A count
  // above it is a shard added. For scale in, the lowest count a removal must fall
  // below. A higher count raises it after that count has lasted an hour, so a primary
  // that appears and leaves within the hour is not a shard removed.
  highestShards: number;
  // When the current shard count was first seen. Null on a record stored before it.
  countSince?: number | null;
  closedAt: number | null;
  currentShards: number;
  targetShards: number;
  uncappedTarget: number;
  rules: ScaleRule[];
  evidence: ScaleEvidence;
  targetHistory: ScaleTargetChange[];
  snooze: ScaleSnooze | null;
  actedOn: ScaleActedOn | null;
  // Why a cleared record was cleared; null while open and once acted on.
  clearedReason: ScaleRecommendationClearedReason | null;
  // For a `conditions_changed` clear, the blockers that made removing a shard unsafe.
  clearedBlockers: ScaleInBlocker[] | null;
}

export interface ScaleRecommendationQuery {
  clusterId: string;
  directions?: ScaleDirection[];
  statuses?: ScaleRecommendationStatus[];
  actedOnFrom?: number;
  actedOnTo?: number;
  limit?: number;
}

export interface ScaleSeriesPoint {
  timestamp: number;
  cpuAvg: number | null;
  cpuMax: number | null;
  memoryAvg: number | null;
  memoryMax: number | null;
}

// What Pro sees.
export interface ScaleRecommendationView {
  tier: 'pro';
  clusterId: string;
  connectionId: string;
  evaluation: ScaleEvaluation | null;
  recommendation: ScaleRecommendation | null;
  // A recommendation that was acted on and is still being judged.
  pendingOutcome: ScaleRecommendation | null;
  series: ScaleSeriesPoint[];
  settings: ScaleRecommendationSettings;
}

// What Community sees: the state, and the direction when a recommendation exists.
export interface ScaleRecommendationCommunityView {
  tier: 'community';
  clusterId: string;
  connectionId: string;
  state: ScaleState | null;
  reason: ScaleNotSupportedReason | null;
  readyInMs: number | null;
  direction: ScaleDirection | null;
}

export type ScaleRecommendationRead = ScaleRecommendationView | ScaleRecommendationCommunityView;

export const SCALE_SNOOZE_DAYS = [7, 30] as const;
export type ScaleSnoozeDays = (typeof SCALE_SNOOZE_DAYS)[number];
export const SCALE_SNOOZE_NOTE_MAX = 500;

export interface ScaleSnoozeRequest {
  days: ScaleSnoozeDays;
  note?: string;
}

export interface ScaleRecommendationWebhookData {
  clusterId: string;
  clusterName: string;
  direction: ScaleDirection;
  currentShards: number;
  targetShards: number;
  uncappedTarget: number;
  rules: ScaleRule[];
  cpu: { avg: number | null; max: number | null };
  memory: { avg: number | null; max: number | null };
  link: string;
  message: string;
  timestamp: number;
  instance: { host: string; port: number };
  connectionId: string;
  // Connections of the cluster other than the one the event is filed under; the event
  // is copied to the webhooks scoped to each.
  alsoScopedTo?: readonly string[];
}

// scale_out: a scale-in recommendation cleared because the cluster now needs more shards.
// conditions_changed: a scale-in recommendation cleared at once because removing a shard
// is no longer safe.
export type ScaleRecommendationClearedReason =
  | 'cleared'
  | 'acted_on'
  | 'disabled'
  | 'scale_out'
  | 'conditions_changed';

export interface ScaleRecommendationClearedWebhookData extends ScaleRecommendationWebhookData {
  reason: ScaleRecommendationClearedReason;
  shardsAfter: number | null;
}

export const SCALE_SAMPLE_RETENTION_MS = 35 * 24 * 60 * 60_000;
// In-memory storage keeps the samples in the heap; 7 days still covers the forecast.
export const SCALE_MEMORY_SAMPLE_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const SCALE_TARGET_HISTORY_MAX = 50;
export const SCALE_CLEAR_AFTER_MS = 24 * 60 * 60_000;
export const SCALE_FORECAST_FIT_MS = 7 * 24 * 60 * 60_000;
export const SCALE_FORECAST_MIN_SPAN_MS = 24 * 60 * 60_000;

// Scale in, as fixed by the spec: 14 days of history at 80% coverage, and on every one
// of them, busiest hour included, at most 40% average and 60% on the busiest primary,
// for CPU and for memory. The data of the removed shard must fit on the rest with 1.5
// times headroom.
export const SCALE_IN_HISTORY_DAYS = 14;
export const SCALE_IN_HISTORY_MS = SCALE_IN_HISTORY_DAYS * 24 * 60 * 60_000;
export const SCALE_IN_AVG_PERCENT = 40;
export const SCALE_IN_MAX_PERCENT = 60;
export const SCALE_IN_MEMORY_HEADROOM = 1.5;
// An open recommendation also reads the last 60 minutes. That summary, and any hour,
// counts for a measure's busiest hour only with 48 of its minutes covered for it.
export const SCALE_IN_RECENT_MINUTES = 60;
export const SCALE_IN_RECENT_MIN_MINUTES = 48;
// After a recommendation cleared because removing a shard was no longer safe, none opens
// again for a day when the memory checks caused it, and for 14 days when the load or the
// projection did: the same wait a busy complete hour causes.
export const SCALE_IN_REOPEN_AFTER_MS = 24 * 60 * 60_000;
export const SCALE_IN_LOAD_BLOCKERS: readonly ScaleInBlocker[] = ['load', 'projection'];
// The 14 complete UTC days and the part of today: up to 15 days of samples.
export const SCALE_IN_RETENTION_DAYS = 15;
// Three primaries is the open-source minimum; ElastiCache and MemoryDB allow one.
export const SCALE_IN_SELF_MANAGED_FLOOR = 3;
export const SCALE_IN_AWS_FLOOR = 1;
