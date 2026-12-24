import { ANOMALY_DETECTOR_METRICS } from '@betterdb/shared';
import {
  API_METRIC_TYPES,
  DETECTOR_DEFAULTS,
  MetricType,
  normalizeDetectorConfigMap,
  resolveDetectorConfig,
  sanitizeStoredOverride,
  toApiDetectorConfig,
  toSpikeDetectorConfig,
} from '../anomaly.types';

describe('disabled absolute threshold normalization', () => {
  it('maps null absolutes back to Infinity', () => {
    const out = normalizeDetectorConfigMap({
      acl_denied: { criticalAbsolute: null, warningAbsolute: 5 },
    });
    expect(out.acl_denied?.criticalAbsolute).toBe(Number.POSITIVE_INFINITY);
    expect(out.acl_denied?.warningAbsolute).toBe(5);
  });

  it('returns {} for null / non-object input', () => {
    expect(normalizeDetectorConfigMap(null)).toEqual({});
    expect(normalizeDetectorConfigMap('x')).toEqual({});
  });

  it('resolveDetectorConfig never yields a null absolute', () => {
    const resolved = resolveDetectorConfig(MetricType.acl_denied, {
      acl_denied: { criticalAbsolute: null as unknown as number },
    });
    expect(resolved.criticalAbsolute).toBe(Number.POSITIVE_INFINITY);
  });

  it('sanitizers never emit null; overrides map disabled to 0', () => {
    expect(sanitizeStoredOverride({ criticalAbsolute: null as unknown as number })).toEqual({
      criticalAbsolute: 0,
    });
    expect(
      sanitizeStoredOverride({ criticalAbsolute: Number.POSITIVE_INFINITY, warningZScore: 2.5 }),
    ).toEqual({ criticalAbsolute: 0, warningZScore: 2.5 });
    expect(sanitizeStoredOverride({ warningZScore: 2.5 })).toEqual({ warningZScore: 2.5 });
    const api = toApiDetectorConfig(
      resolveDetectorConfig(MetricType.acl_denied, {
        acl_denied: { criticalAbsolute: Number.POSITIVE_INFINITY },
      }),
    );
    expect(api).not.toHaveProperty('criticalAbsolute');
    expect(JSON.stringify(api)).not.toContain('null');
  });
});

describe('non-finite non-absolute fields', () => {
  it('resolveDetectorConfig falls back to defaults for null z-score/count/cooldown', () => {
    const r = resolveDetectorConfig(MetricType.connections, {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      connections: { warningZScore: null, consecutiveRequired: null, cooldownMs: null } as any,
    });
    expect(r.warningZScore).toBe(DETECTOR_DEFAULTS.connections.warningZScore);
    expect(r.consecutiveRequired).toBe(DETECTOR_DEFAULTS.connections.consecutiveRequired);
    expect(r.cooldownMs).toBe(DETECTOR_DEFAULTS.connections.cooldownMs);
  });

  it('normalizeDetectorConfigMap drops persisted nulls and empty overrides', () => {
    const out = normalizeDetectorConfigMap({
      connections: { warningZScore: null, cooldownMs: 5000 },
      ops_per_sec: { criticalZScore: null },
    });
    expect(out.connections).toEqual({ cooldownMs: 5000 });
    expect(out).not.toHaveProperty('ops_per_sec');
  });
});

describe('metric list sync', () => {
  it('shared metric list matches MetricType', () => {
    expect([...ANOMALY_DETECTOR_METRICS].sort()).toEqual([...API_METRIC_TYPES].sort());
  });
});

describe('noise floors', () => {
  it('ships the per-metric floors from the defaults table', () => {
    expect(DETECTOR_DEFAULTS.fragmentation_ratio).toMatchObject({
      minAbsoluteChange: 0.1,
      minRelativeChange: 0.05,
      minStdDev: 0.02,
    });
    expect(DETECTOR_DEFAULTS.cpu_utilization).toMatchObject({
      minAbsoluteChange: 10,
      minRelativeChange: 0,
      minStdDev: 1,
    });
    expect(DETECTOR_DEFAULTS.memory_used).toMatchObject({
      minAbsoluteChange: 16 * 1024 * 1024,
      minRelativeChange: 0.05,
      minStdDev: 0,
    });
    expect(DETECTOR_DEFAULTS.slowlog_last_id).toMatchObject({
      minAbsoluteChange: 3,
      minStdDev: 0.5,
    });
    for (const metric of [MetricType.acl_denied, MetricType.error_replies]) {
      expect(DETECTOR_DEFAULTS[metric]).toMatchObject({
        minAbsoluteChange: 0,
        minRelativeChange: 0,
        minStdDev: 0,
      });
    }
  });

  it('keeps the current cpu_utilization z-score thresholds', () => {
    expect(DETECTOR_DEFAULTS.cpu_utilization).toMatchObject({
      warningZScore: 2,
      criticalZScore: 3,
      consecutiveRequired: 3,
      cooldownMs: 60_000,
    });
  });

  it('merges a floor override field by field and lets 0 turn a floor off', () => {
    const resolved = resolveDetectorConfig(MetricType.fragmentation_ratio, {
      fragmentation_ratio: { minAbsoluteChange: 0 },
    });
    expect(resolved.minAbsoluteChange).toBe(0);
    expect(resolved.minRelativeChange).toBe(0.05);
    expect(resolved.minStdDev).toBe(0.02);
    expect(toSpikeDetectorConfig(resolved)).toMatchObject({
      minAbsoluteChange: 0,
      minRelativeChange: 0.05,
      minStdDev: 0.02,
    });
  });

  it('falls back to the default floor for a persisted null', () => {
    const map = normalizeDetectorConfigMap({ connections: { minStdDev: null, minAbsoluteChange: 8 } });
    expect(map.connections).toEqual({ minAbsoluteChange: 8 });
    const resolved = resolveDetectorConfig(MetricType.connections, {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      connections: { minStdDev: null } as any,
    });
    expect(resolved.minStdDev).toBe(DETECTOR_DEFAULTS.connections.minStdDev);
  });

  it('lists the three floors in the API shape for every metric', () => {
    for (const metric of API_METRIC_TYPES) {
      const api = toApiDetectorConfig(DETECTOR_DEFAULTS[metric]);
      expect(api).toHaveProperty('minAbsoluteChange');
      expect(api).toHaveProperty('minRelativeChange');
      expect(api).toHaveProperty('minStdDev');
    }
    expect(API_METRIC_TYPES).toContain('cpu_utilization');
  });
});
