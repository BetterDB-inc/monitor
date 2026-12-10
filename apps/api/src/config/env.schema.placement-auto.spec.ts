import { envSchema } from './env.schema';

describe('BETTERDB_PLACEMENT_AUTO', () => {
  it('is off by default', () => {
    expect(envSchema.parse({}).BETTERDB_PLACEMENT_AUTO).toBe(false);
  });

  it('turns on only for true', () => {
    expect(envSchema.parse({ BETTERDB_PLACEMENT_AUTO: 'true' }).BETTERDB_PLACEMENT_AUTO).toBe(true);
    expect(envSchema.parse({ BETTERDB_PLACEMENT_AUTO: 'yes' }).BETTERDB_PLACEMENT_AUTO).toBe(false);
  });
});
