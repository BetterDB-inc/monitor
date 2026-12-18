import { Logger } from '@nestjs/common';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ActivityInput, ActivityService } from '../activity/activity.service';
import type { UsageTelemetryService } from '../telemetry/usage-telemetry.service';
import { BootstrapLock } from './bootstrap-lock';
import { BootstrapOwnerSeeder, resolveBootstrapOwner } from './bootstrap-owner';
import type { BootstrapOwner } from './bootstrap-owner';
import { CLIENT_IP_HEADER, countUsers, createBetterAuth } from './better-auth.factory';
import type { BetterAuthInstance } from './better-auth.factory';
import { resolveWorkspaceConfig } from './workspace-config';

const ORIGIN = 'http://localhost:3001';
const OWNER: BootstrapOwner = {
  email: 'owner@example.com',
  password: 'correct horse battery',
  name: 'Owner',
};

const dirs: string[] = [];

function secretFile(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'bootstrap-owner-'));
  dirs.push(dir);
  const path = join(dir, 'secret');
  writeFileSync(path, content);
  return path;
}

afterAll(() => {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function buildAuth(): Promise<BetterAuthInstance> {
  return createBetterAuth({
    handle: { kind: 'memory' },
    secret: 's'.repeat(40),
    config: resolveWorkspaceConfig({ AUTH_PUBLIC_URL: ORIGIN }),
  });
}

function httpSignUp(auth: BetterAuthInstance, email: string): Promise<Response> {
  return auth.handler(
    new Request(`${ORIGIN}/auth/sign-up/email`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: ORIGIN,
        [CLIENT_IP_HEADER]: '10.0.0.1',
      },
      body: JSON.stringify({ email, password: 'another long password', name: 'Visitor' }),
    }),
  );
}

function httpSignIn(auth: BetterAuthInstance, email: string, password: string): Promise<Response> {
  return auth.handler(
    new Request(`${ORIGIN}/auth/sign-in/email`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: ORIGIN,
        [CLIENT_IP_HEADER]: '10.0.0.1',
      },
      body: JSON.stringify({ email, password }),
    }),
  );
}

async function users(auth: BetterAuthInstance) {
  const context = await auth.$context;
  return context.adapter.findMany<{
    id: string;
    email: string;
    name: string;
    role: string;
    isOwner: boolean;
  }>({
    model: 'user',
  });
}

async function sessionCount(auth: BetterAuthInstance): Promise<number> {
  const context = await auth.$context;
  return context.adapter.count({ model: 'session' });
}

function seederFor(auth: BetterAuthInstance, owner: BootstrapOwner | null) {
  const activity: ActivityInput[] = [];
  const firstRegisters: unknown[] = [];
  const seeder = new BootstrapOwnerSeeder(
    auth,
    new BootstrapLock(),
    {
      record: async (input: ActivityInput) => void activity.push(input),
    } as unknown as ActivityService,
    {
      trackWorkspaceFirstRegister: async (opts: unknown) => void firstRegisters.push(opts),
    } as unknown as UsageTelemetryService,
    owner,
  );
  return { seeder, activity, firstRegisters };
}

describe('resolveBootstrapOwner', () => {
  it('is null when no bootstrap owner is configured', () => {
    expect(resolveBootstrapOwner({})).toBeNull();
  });

  it('reads the secrets from files and defaults the name to the email local part', () => {
    expect(
      resolveBootstrapOwner({
        AUTH_BOOTSTRAP_EMAIL_FILE: secretFile('ops@example.com\n'),
        AUTH_BOOTSTRAP_PASSWORD_FILE: secretFile('correct horse battery\n'),
      }),
    ).toEqual({ email: 'ops@example.com', password: 'correct horse battery', name: 'ops' });
  });

  it('keeps an explicit name', () => {
    expect(
      resolveBootstrapOwner({
        AUTH_BOOTSTRAP_EMAIL: 'ops@example.com',
        AUTH_BOOTSTRAP_PASSWORD: 'correct horse battery',
        AUTH_BOOTSTRAP_NAME: 'Platform team',
      }),
    ).toEqual({
      email: 'ops@example.com',
      password: 'correct horse battery',
      name: 'Platform team',
    });
  });

  it('fails when a secret file cannot be read', () => {
    expect(() =>
      resolveBootstrapOwner({
        AUTH_BOOTSTRAP_EMAIL: 'ops@example.com',
        AUTH_BOOTSTRAP_PASSWORD_FILE: '/nonexistent/password',
      }),
    ).toThrow('AUTH_BOOTSTRAP_PASSWORD_FILE: cannot read the file it names (ENOENT)');
  });
});

describe('BootstrapOwnerSeeder', () => {
  let log: jest.SpyInstance;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    log.mockRestore();
    warn.mockRestore();
  });

  it('creates the owner as an admin in an empty workspace, and the owner can sign in', async () => {
    const auth = await buildAuth();
    await seederFor(auth, OWNER).seeder.onApplicationBootstrap();

    expect(await users(auth)).toEqual([
      expect.objectContaining({ email: OWNER.email, name: 'Owner', role: 'admin', isOwner: true }),
    ]);
    expect((await httpSignIn(auth, OWNER.email, OWNER.password)).status).toBe(200);
    expect(log).toHaveBeenCalledWith(`Bootstrap owner created: ${OWNER.email}`);
  });

  it('closes UI sign-up once the owner exists', async () => {
    const auth = await buildAuth();
    await seederFor(auth, OWNER).seeder.onApplicationBootstrap();

    const response = await httpSignUp(auth, 'stranger@example.com');
    expect(response.status).toBe(403);
    expect(await response.text()).toContain('Registration is closed');
  });

  it('leaves no session behind', async () => {
    const auth = await buildAuth();
    await seederFor(auth, OWNER).seeder.onApplicationBootstrap();

    expect(await sessionCount(auth)).toBe(0);
  });

  it('records the activity and the first-register telemetry', async () => {
    const auth = await buildAuth();
    const { seeder, activity, firstRegisters } = seederFor(auth, OWNER);
    await seeder.onApplicationBootstrap();

    const [owner] = await users(auth);
    expect(activity).toEqual([
      {
        actor: { userId: owner.id, email: OWNER.email, via: 'system', tokenId: null },
        action: 'auth.bootstrap',
        statusCode: 201,
        ip: '',
      },
    ]);
    expect(firstRegisters).toEqual([{ method: 'bootstrap' }]);
  });

  it('reports the email as Better Auth stored it, lowercased', async () => {
    const auth = await buildAuth();
    const { seeder, activity } = seederFor(auth, { ...OWNER, email: 'Owner@Example.COM' });
    await seeder.onApplicationBootstrap();

    expect((await users(auth)).map((user) => user.email)).toEqual(['owner@example.com']);
    expect(activity[0].actor.email).toBe('owner@example.com');
    expect(log).toHaveBeenCalledWith('Bootstrap owner created: owner@example.com');
  });

  it('keeps the owner and starts when the sign-up session cannot be deleted', async () => {
    const auth = await buildAuth();
    const context = await auth.$context;
    jest
      .spyOn(context.internalAdapter, 'deleteSession')
      .mockRejectedValueOnce(new Error('connection reset'));
    const { seeder, activity } = seederFor(auth, OWNER);
    await seeder.onApplicationBootstrap();

    expect((await users(auth)).map((user) => user.email)).toEqual([OWNER.email]);
    expect(activity).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(
      "Bootstrap owner's sign-up session not deleted: connection reset",
    );
  });

  it('does nothing when the workspace already has users', async () => {
    const auth = await buildAuth();
    expect((await httpSignUp(auth, 'first@example.com')).status).toBe(200);
    const { seeder, activity, firstRegisters } = seederFor(auth, OWNER);
    await seeder.onApplicationBootstrap();

    expect((await users(auth)).map((user) => user.email)).toEqual(['first@example.com']);
    expect(activity).toEqual([]);
    expect(firstRegisters).toEqual([]);
    expect(log).toHaveBeenCalledWith('Bootstrap owner skipped: workspace already has users');
  });

  it('does nothing when no bootstrap owner is configured', async () => {
    const auth = await buildAuth();
    await seederFor(auth, null).seeder.onApplicationBootstrap();

    expect(await countUsers(auth)).toBe(0);
  });

  it('fails startup when Better Auth rejects the password', async () => {
    const auth = await buildAuth();
    const seeder = seederFor(auth, { ...OWNER, password: 'short' }).seeder;

    await expect(seeder.onApplicationBootstrap()).rejects.toThrow(
      /^Bootstrap owner not created from AUTH_BOOTSTRAP_EMAIL and AUTH_BOOTSTRAP_PASSWORD: .*Password too short/,
    );
    expect(await countUsers(auth)).toBe(0);
  });

  it('fails startup when the user was stored but its password was not', async () => {
    // Storage without transactions (Turso, memory) keeps the user row when
    // saving the credential fails. That user cannot sign in, so it must not
    // count as "already seeded".
    const auth = await buildAuth();
    const context = await auth.$context;
    jest
      .spyOn(context.internalAdapter, 'linkAccount')
      .mockRejectedValueOnce(new Error('connection reset'));
    const { seeder } = seederFor(auth, OWNER);

    await expect(seeder.onApplicationBootstrap()).rejects.toThrow(
      /^Bootstrap owner not created from .*: connection reset$/,
    );
    expect(log).not.toHaveBeenCalledWith('Bootstrap owner skipped: workspace already has users');
  });

  it('treats a user created by another process mid-seed as already seeded', async () => {
    const auth = await buildAuth();
    const signUpEmail = auth.api.signUpEmail;
    jest.spyOn(auth.api, 'signUpEmail').mockImplementationOnce(async (input) => {
      await httpSignUp(auth, 'other-process@example.com');
      return signUpEmail(input);
    });
    const { seeder, activity } = seederFor(auth, OWNER);
    await seeder.onApplicationBootstrap();

    expect((await users(auth)).map((user) => user.email)).toEqual(['other-process@example.com']);
    expect(activity).toEqual([]);
    expect(log).toHaveBeenCalledWith('Bootstrap owner skipped: workspace already has users');
  });

  it('treats a duplicate email from another process as already seeded', async () => {
    // Two processes that both pass the sign-up hook: the loser hits the
    // unique email instead of "Registration is closed".
    const auth = await buildAuth();
    jest.spyOn(auth.api, 'signUpEmail').mockImplementationOnce(async () => {
      const context = await auth.$context;
      await context.internalAdapter.createUser(
        { email: OWNER.email, name: 'Other process' },
        { method: 'email-password' },
      );
      throw Object.assign(new Error('User already exists. Use another email.'), {
        body: { code: 'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL' },
      });
    });
    const { seeder, activity } = seederFor(auth, OWNER);
    await seeder.onApplicationBootstrap();

    expect(await countUsers(auth)).toBe(1);
    expect(activity).toEqual([]);
    expect(log).toHaveBeenCalledWith('Bootstrap owner skipped: workspace already has users');
  });
});
