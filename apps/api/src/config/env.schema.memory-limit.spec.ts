import { envSchema } from './env.schema';

describe('memory limit variables', () => {
  it.each(['DB_MEMORY_LIMIT_BYTES', 'CLOUD_VALKEY_MEMORY_LIMIT_BYTES'])(
    '%s is unset when empty, and refused when it is no limit',
    (name) => {
      const read = (value: string) => envSchema.safeParse({ [name]: value });
      expect(read('')).toMatchObject({ success: true });
      expect(read('').data).not.toHaveProperty(name, 0);
      expect(read(' ').success).toBe(true);
      expect(read('805306368').data).toHaveProperty(name, 805306368);
      expect(read('512Mi').success).toBe(false);
      expect(read('0').success).toBe(false);
    },
  );
});
