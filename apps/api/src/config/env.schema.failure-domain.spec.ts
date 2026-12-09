import { envSchema } from './env.schema';

describe('ANOMALY_FAILURE_DOMAIN_ENABLED', () => {
  it('is on by default', () => {
    expect(envSchema.parse({}).ANOMALY_FAILURE_DOMAIN_ENABLED).toBe(true);
  });

  it.each(['false', '0', 'off', 'no'])('is turned off by %s', (value) => {
    const parsed = envSchema.parse({ ANOMALY_FAILURE_DOMAIN_ENABLED: value });
    expect(parsed.ANOMALY_FAILURE_DOMAIN_ENABLED).toBe(false);
  });
});
