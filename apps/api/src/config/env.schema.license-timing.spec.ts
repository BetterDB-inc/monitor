import { envSchema } from './env.schema';

// The license service clamps these into range at startup (boundedMsFromEnv),
// so values that parsed before the clamp existed must keep parsing.
describe('license timing env', () => {
  it('accepts cache and stale values above the runtime limits', () => {
    const result = envSchema.safeParse({
      LICENSE_CACHE_TTL_MS: '86400000',
      LICENSE_MAX_STALE_MS: '2592000000',
    });
    expect(result.success).toBe(true);
  });

  it('accepts a version check interval above the timer limit', () => {
    expect(envSchema.safeParse({ VERSION_CHECK_INTERVAL_MS: '3000000000' }).success).toBe(true);
  });

  it('still rejects values below one minute', () => {
    expect(envSchema.safeParse({ LICENSE_CACHE_TTL_MS: '1000' }).success).toBe(false);
    expect(envSchema.safeParse({ LICENSE_MAX_STALE_MS: '1000' }).success).toBe(false);
  });
});
