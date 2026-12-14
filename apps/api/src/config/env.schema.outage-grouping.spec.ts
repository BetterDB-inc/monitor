import { envSchema } from './env.schema';
import configuration from './configuration';

describe('cluster outage grouping settings', () => {
  it('defaults', () => {
    const parsed = envSchema.parse({});
    expect(parsed.ANOMALY_OUTAGE_GROUP_WINDOW_MS).toBe(10000);
    expect(parsed.ANOMALY_OUTAGE_GROUP_MIN_NODES).toBe(2);
    expect(parsed.ANOMALY_OUTAGE_GROUP_MAX_HOLD_MS).toBe(86400000);
  });

  it('accepts a window of 0 to turn grouping off', () => {
    expect(
      envSchema.parse({ ANOMALY_OUTAGE_GROUP_WINDOW_MS: '0' }).ANOMALY_OUTAGE_GROUP_WINDOW_MS,
    ).toBe(0);
  });

  it('rejects a window longer than a timer can wait', () => {
    expect(
      envSchema.parse({ ANOMALY_OUTAGE_GROUP_WINDOW_MS: '2147483647' }).ANOMALY_OUTAGE_GROUP_WINDOW_MS,
    ).toBe(2147483647);
    expect(() => envSchema.parse({ ANOMALY_OUTAGE_GROUP_WINDOW_MS: '2147483648' })).toThrow();
  });

  it('rejects a negative window', () => {
    expect(() => envSchema.parse({ ANOMALY_OUTAGE_GROUP_WINDOW_MS: '-1' })).toThrow();
  });

  it('rejects a minimum of fewer than 2 nodes', () => {
    expect(() => envSchema.parse({ ANOMALY_OUTAGE_GROUP_MIN_NODES: '1' })).toThrow();
  });

  it('rejects a negative maximum hold', () => {
    expect(() => envSchema.parse({ ANOMALY_OUTAGE_GROUP_MAX_HOLD_MS: '-1' })).toThrow();
  });

  it('exposes the settings under anomaly', () => {
    const saved = { ...process.env };
    process.env.ANOMALY_OUTAGE_GROUP_WINDOW_MS = '0';
    process.env.ANOMALY_OUTAGE_GROUP_MIN_NODES = '4';
    delete process.env.ANOMALY_OUTAGE_GROUP_MAX_HOLD_MS;
    try {
      const anomaly = configuration().anomaly;
      expect(anomaly.outageGroupWindowMs).toBe(0);
      expect(anomaly.outageGroupMinNodes).toBe(4);
      expect(anomaly.outageGroupMaxHoldMs).toBe(86400000);
    } finally {
      process.env = saved;
    }
  });

  it('reads the settings the way the schema validates them', () => {
    const saved = { ...process.env };
    process.env.ANOMALY_OUTAGE_GROUP_WINDOW_MS = '1e4';
    process.env.ANOMALY_OUTAGE_GROUP_MIN_NODES = '3e0';
    process.env.ANOMALY_OUTAGE_GROUP_MAX_HOLD_MS = '6e4';
    try {
      const anomaly = configuration().anomaly;
      const parsed = envSchema.parse(process.env);
      expect(anomaly.outageGroupWindowMs).toBe(parsed.ANOMALY_OUTAGE_GROUP_WINDOW_MS);
      expect(anomaly.outageGroupMinNodes).toBe(parsed.ANOMALY_OUTAGE_GROUP_MIN_NODES);
      expect(anomaly.outageGroupMaxHoldMs).toBe(parsed.ANOMALY_OUTAGE_GROUP_MAX_HOLD_MS);
    } finally {
      process.env = saved;
    }
  });
});
