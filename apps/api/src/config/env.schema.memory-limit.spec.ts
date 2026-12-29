import configuration from './configuration';
import { envSchema } from './env.schema';
import { MEMORY_LIMIT_MAX_BYTES } from '../connections/memory-limit';

const MiB = 1024 * 1024;

describe('DB_MEMORY_LIMIT_BYTES', () => {
  const saved = process.env.DB_MEMORY_LIMIT_BYTES;

  afterEach(() => {
    if (saved === undefined) delete process.env.DB_MEMORY_LIMIT_BYTES;
    else process.env.DB_MEMORY_LIMIT_BYTES = saved;
  });

  const configured = (value?: string) => {
    if (value === undefined) delete process.env.DB_MEMORY_LIMIT_BYTES;
    else process.env.DB_MEMORY_LIMIT_BYTES = value;
    return configuration().database.memoryLimitBytes;
  };

  it('is not set by default', () => {
    expect(envSchema.parse({}).DB_MEMORY_LIMIT_BYTES).toBeUndefined();
    expect(configured()).toBeUndefined();
  });

  it.each(['', ' '])('is not set when it is %p', (value) => {
    const parsed = envSchema.parse({
      DB_MEMORY_LIMIT_BYTES: value,
      CLOUD_VALKEY_MEMORY_LIMIT_BYTES: value,
    });
    expect(parsed.DB_MEMORY_LIMIT_BYTES).toBeUndefined();
    expect(parsed.CLOUD_VALKEY_MEMORY_LIMIT_BYTES).toBeUndefined();
    expect(configured(value)).toBeUndefined();
  });

  it('reaches the database config as a number of bytes', () => {
    expect(envSchema.parse({ DB_MEMORY_LIMIT_BYTES: '805306368' }).DB_MEMORY_LIMIT_BYTES).toBe(
      805306368,
    );
    expect(configured('805306368')).toBe(805306368);
  });

  it.each([MiB, MEMORY_LIMIT_MAX_BYTES])('accepts %d', (bytes) => {
    expect(envSchema.parse({ DB_MEMORY_LIMIT_BYTES: String(bytes) }).DB_MEMORY_LIMIT_BYTES).toBe(
      bytes,
    );
    expect(configured(String(bytes))).toBe(bytes);
  });

  it.each(['0', '-1', '768', String(MiB - 1), '1.5', '768m', String(MEMORY_LIMIT_MAX_BYTES + 1)])(
    'rejects %p, and gives the config no limit for it',
    (value) => {
      expect(envSchema.safeParse({ DB_MEMORY_LIMIT_BYTES: value }).success).toBe(false);
      expect(configured(value)).toBeUndefined();
    },
  );
});
