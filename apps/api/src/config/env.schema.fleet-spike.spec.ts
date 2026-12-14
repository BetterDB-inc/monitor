import { envSchema } from './env.schema';
import configuration from './configuration';

describe('cluster-wide spike collapse settings', () => {
  it('defaults', () => {
    const parsed = envSchema.parse({});
    expect(parsed.ANOMALY_FLEET_WINDOW_MS).toBe(10000);
    expect(parsed.ANOMALY_FLEET_MIN_FRACTION).toBe(0.5);
    expect(parsed.ANOMALY_FLEET_MIN_NODES).toBe(3);
    expect(parsed.ANOMALY_FLEET_HOLD_MS).toBe(300000);
  });

  it('accepts a window of 0 to turn the feature off', () => {
    expect(envSchema.parse({ ANOMALY_FLEET_WINDOW_MS: '0' }).ANOMALY_FLEET_WINDOW_MS).toBe(0);
  });

  it.each(['0', '1.5', '-0.1'])('rejects a minimum fraction of %s', (value) => {
    expect(() => envSchema.parse({ ANOMALY_FLEET_MIN_FRACTION: value })).toThrow();
  });

  it('rejects a minimum of fewer than 2 nodes', () => {
    expect(() => envSchema.parse({ ANOMALY_FLEET_MIN_NODES: '1' })).toThrow();
  });

  it('exposes the settings under anomaly', () => {
    const saved = { ...process.env };
    process.env.ANOMALY_FLEET_WINDOW_MS = '0';
    process.env.ANOMALY_FLEET_MIN_FRACTION = '0.75';
    try {
      const anomaly = configuration().anomaly;
      expect(anomaly.fleetWindowMs).toBe(0);
      expect(anomaly.fleetMinFraction).toBe(0.75);
      expect(anomaly.fleetMinNodes).toBe(3);
      expect(anomaly.fleetHoldMs).toBe(300000);
    } finally {
      process.env = saved;
    }
  });
});
