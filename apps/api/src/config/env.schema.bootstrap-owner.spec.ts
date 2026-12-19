import { envSchema } from './env.schema';

function issues(env: Record<string, string>): string[] {
  const result = envSchema.safeParse(env);
  if (result.success) {
    return [];
  }
  return result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
}

describe('AUTH_BOOTSTRAP_* env vars', () => {
  it('accepts no bootstrap owner at all', () => {
    expect(issues({})).toEqual([]);
  });

  it('accepts an email and password, in either form', () => {
    expect(issues({ AUTH_BOOTSTRAP_EMAIL: 'a@example.com', AUTH_BOOTSTRAP_PASSWORD: 'x' })).toEqual(
      [],
    );
    expect(
      issues({
        AUTH_BOOTSTRAP_EMAIL_FILE: '/run/secrets/email',
        AUTH_BOOTSTRAP_PASSWORD_FILE: '/run/secrets/password',
        AUTH_BOOTSTRAP_NAME: 'Ops',
      }),
    ).toEqual([]);
  });

  it('treats empty values as unset', () => {
    expect(issues({ AUTH_BOOTSTRAP_EMAIL: '', AUTH_BOOTSTRAP_PASSWORD_FILE: '' })).toEqual([]);
  });

  it('refuses a plain value and a _FILE for the same variable', () => {
    expect(
      issues({
        AUTH_BOOTSTRAP_EMAIL: 'a@example.com',
        AUTH_BOOTSTRAP_PASSWORD: 'x',
        AUTH_BOOTSTRAP_PASSWORD_FILE: '/run/secrets/password',
      }),
    ).toEqual([
      'AUTH_BOOTSTRAP_PASSWORD: Set either AUTH_BOOTSTRAP_PASSWORD or AUTH_BOOTSTRAP_PASSWORD_FILE, not both',
    ]);
  });

  it('refuses an email without a password, a password without an email, and a lone name', () => {
    const message =
      'AUTH_BOOTSTRAP_EMAIL: The bootstrap owner needs both an email (AUTH_BOOTSTRAP_EMAIL or AUTH_BOOTSTRAP_EMAIL_FILE) and a password (AUTH_BOOTSTRAP_PASSWORD or AUTH_BOOTSTRAP_PASSWORD_FILE)';
    expect(issues({ AUTH_BOOTSTRAP_EMAIL: 'a@example.com' })).toEqual([message]);
    expect(issues({ AUTH_BOOTSTRAP_PASSWORD_FILE: '/run/secrets/password' })).toEqual([message]);
    expect(issues({ AUTH_BOOTSTRAP_NAME: 'Ops' })).toEqual([message]);
  });

  it('refuses a bootstrap owner when the workspace is disabled or in cloud mode', () => {
    const owner = { AUTH_BOOTSTRAP_EMAIL: 'a@example.com', AUTH_BOOTSTRAP_PASSWORD: 'x' };
    expect(issues({ ...owner, WORKSPACE_DISABLED: 'true' })).toEqual([
      'AUTH_BOOTSTRAP_EMAIL: AUTH_BOOTSTRAP_* cannot be used with WORKSPACE_DISABLED=true, which turns off sign-in and users',
    ]);
    expect(
      issues({
        ...owner,
        CLOUD_MODE: 'true',
        OTEL_INGEST_TOKEN: 't',
        PROMETHEUS_METRICS_TOKEN: 't',
      }),
    ).toEqual([
      'AUTH_BOOTSTRAP_EMAIL: AUTH_BOOTSTRAP_* cannot be used with CLOUD_MODE, where the hosted service manages users',
    ]);
  });
});
