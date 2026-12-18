import { Logger } from '@nestjs/common';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ActivityInput, ActivityService } from '../activity/activity.service';
import type { UsageTelemetryService } from '../telemetry/usage-telemetry.service';
import { BootstrapLock } from './bootstrap-lock';
import { BootstrapOwnerSeeder, resolveBootstrapOwner } from './bootstrap-owner';
import type { BootstrapOwner } from './bootstrap-owner';
import {
  CLIENT_IP_HEADER,
  countUsers,
  createBetterAuth,
  REGISTRATION_CLOSED,
  runBetterAuthMigrations,
} from './better-auth.factory';
import type { BetterAuthInstance } from './better-auth.factory';
import { openLibsqlDatabase } from '../storage/adapters/libsql-driver';
import type { RawDatabaseHandle } from '../storage/raw-database-handle';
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

async function buildAuth(
  handle: RawDatabaseHandle = { kind: 'memory' },
): Promise<BetterAuthInstance> {
  const auth = await createBetterAuth({
    handle,
    secret: 's'.repeat(40),
    config: resolveWorkspaceConfig({ AUTH_PUBLIC_URL: ORIGIN }),
  });
  await runBetterAuthMigrations(auth, handle);
  return auth;
}

// Turso's driver over a local file: Better Auth runs it without transactions.
async function libsqlHandle(): Promise<RawDatabaseHandle> {
  const dir = mkdtempSync(join(tmpdir(), 'bootstrap-owner-'));
  dirs.push(dir);
  return { kind: 'libsql', db: await openLibsqlDatabase({ url: join(dir, 'auth.db') }) };
}

// Better Auth's rate limiter is shared by every instance in this file and
// allows 3 sign-ups per IP, so each request comes from its own address.
let nextIp = 1;
function clientIp(): string {
  nextIp += 1;
  return `10.0.${Math.floor(nextIp / 250)}.${nextIp % 250}`;
}

function httpSignUp(auth: BetterAuthInstance, email: string): Promise<Response> {
  return auth.handler(
    new Request(`${ORIGIN}/auth/sign-up/email`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: ORIGIN,
        [CLIENT_IP_HEADER]: clientIp(),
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
        [CLIENT_IP_HEADER]: clientIp(),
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

// An owner whose password was never stored, as a sign-up on Turso leaves
// when its second write fails.
async function halfCreatedOwner(auth: BetterAuthInstance): Promise<{ id: string }> {
  const context = await auth.$context;
  return context.internalAdapter.createUser(
    { email: OWNER.email, name: OWNER.name, role: 'admin', isOwner: true },
    { method: 'email-password' },
  );
}

// Moves the clock past the grace period in which a half-created owner may
// still be another process's sign-up in progress.
function afterGracePeriod(): void {
  const now = Date.now();
  jest.spyOn(Date, 'now').mockReturnValue(now + 2 * 60_000);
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
    jest.restoreAllMocks();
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

  it('keeps the seeded owner on every later start', async () => {
    const auth = await buildAuth();
    await seederFor(auth, OWNER).seeder.onApplicationBootstrap();
    const [seeded] = await users(auth);
    afterGracePeriod();
    await seederFor(auth, OWNER).seeder.onApplicationBootstrap();

    expect((await users(auth)).map((user) => user.id)).toEqual([seeded.id]);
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

  it('fails startup when sign-up fails for a reason other than a lost race', async () => {
    // The user row was stored before the error, as storage without
    // transactions allows; a user exists, but this was not a lost race.
    const auth = await buildAuth();
    const context = await auth.$context;
    jest.spyOn(auth.api, 'signUpEmail').mockImplementationOnce(async () => {
      await context.internalAdapter.createUser(
        { email: OWNER.email, name: OWNER.name, role: 'admin', isOwner: true },
        { method: 'email-password' },
      );
      throw new Error('connection reset');
    });
    const { seeder } = seederFor(auth, OWNER);

    await expect(seeder.onApplicationBootstrap()).rejects.toThrow(
      /^Bootstrap owner not created from .*: connection reset$/,
    );
    expect(log).not.toHaveBeenCalledWith('Bootstrap owner skipped: workspace already has users');
  });

  it('fails startup on an error that is not a race refusal, even when a user now exists', async () => {
    const auth = await buildAuth();
    jest.spyOn(auth.api, 'signUpEmail').mockImplementationOnce(async () => {
      expect((await httpSignUp(auth, 'other-process@example.com')).status).toBe(200);
      throw new Error('connection reset');
    });

    await expect(seederFor(auth, OWNER).seeder.onApplicationBootstrap()).rejects.toThrow(
      /connection reset$/,
    );
  });

  it('on Turso, keeps registration closed when the password fails to save, and seeds once the leftover is old enough', async () => {
    const handle = await libsqlHandle();
    const auth = await buildAuth(handle);
    const context = await auth.$context;
    jest
      .spyOn(context.internalAdapter, 'linkAccount')
      .mockRejectedValueOnce(new Error('connection reset'));
    await expect(seederFor(auth, OWNER).seeder.onApplicationBootstrap()).rejects.toThrow(
      /connection reset/,
    );
    // The half-created owner stays, so nobody can register in the meantime.
    expect((await httpSignUp(auth, 'stranger@example.com')).status).toBe(403);

    // An immediate restart cannot tell it from another process's sign-up
    // still in progress, so it fails again.
    const restarted = await buildAuth(handle);
    await expect(seederFor(restarted, OWNER).seeder.onApplicationBootstrap()).rejects.toThrow(
      /^Bootstrap owner owner@example\.com has no password yet: a sign-up failed part-way, or another process is still finishing one\. The first start after \d{4}-\d\d-\d\dT[\d:.]+Z removes it and creates it again$/,
    );

    afterGracePeriod();
    await seederFor(restarted, OWNER).seeder.onApplicationBootstrap();
    expect(warn).toHaveBeenCalledWith(
      `Removed half-created bootstrap owner ${OWNER.email}: it had no password`,
    );
    expect((await httpSignIn(restarted, OWNER.email, OWNER.password)).status).toBe(200);
  });

  it('on Turso, does not take an insert that landed but reported an error for a lost race', async () => {
    const handle = await libsqlHandle();
    const auth = await buildAuth(handle);
    const context = await auth.$context;
    const createUser = context.internalAdapter.createUser.bind(context.internalAdapter);
    jest
      .spyOn(context.internalAdapter, 'createUser')
      .mockImplementationOnce(async (...args: Parameters<typeof createUser>) => {
        await createUser(...args);
        throw new Error('fetch failed');
      });

    await expect(seederFor(auth, OWNER).seeder.onApplicationBootstrap()).rejects.toThrow(
      /Failed to create user/,
    );
    expect(log).not.toHaveBeenCalledWith('Bootstrap owner skipped: workspace already has users');
  });

  it('treats a refusal as a lost race only when the owner it left is complete', async () => {
    // Another process is between storing its owner and storing the password.
    const auth = await buildAuth();
    jest.spyOn(auth.api, 'signUpEmail').mockImplementationOnce(async () => {
      await halfCreatedOwner(auth);
      throw Object.assign(new Error(REGISTRATION_CLOSED), {
        body: { message: REGISTRATION_CLOSED },
      });
    });

    await expect(seederFor(auth, OWNER).seeder.onApplicationBootstrap()).rejects.toThrow(
      /Registration is closed/,
    );
    // Not removed: it may still be completed by the other process.
    expect(await countUsers(auth)).toBe(1);
  });

  it('removes a half-created owner left by an earlier start, and seeds', async () => {
    const auth = await buildAuth();
    await halfCreatedOwner(auth);
    afterGracePeriod();
    await seederFor(auth, OWNER).seeder.onApplicationBootstrap();

    expect((await httpSignIn(auth, OWNER.email, OWNER.password)).status).toBe(200);
    expect(warn).toHaveBeenCalledWith(
      `Removed half-created bootstrap owner ${OWNER.email}: it had no password`,
    );
  });

  it('keeps an owner without a sign-in method when other users exist', async () => {
    const auth = await buildAuth();
    const owner = await halfCreatedOwner(auth);
    const context = await auth.$context;
    const member = await context.internalAdapter.createUser(
      { email: 'member@example.com', name: 'Member' },
      { method: 'email-password' },
    );
    await context.internalAdapter.linkAccount({
      userId: member.id,
      providerId: 'credential',
      accountId: member.id,
    });
    afterGracePeriod();
    await seederFor(auth, OWNER).seeder.onApplicationBootstrap();

    expect((await users(auth)).map((user) => user.id).sort()).toEqual([owner.id, member.id].sort());
    expect(log).toHaveBeenCalledWith('Bootstrap owner skipped: workspace already has users');
  });

  it('seeds instead of skipping when another replica removes the half-created owner mid-check', async () => {
    // Both replicas restart after the grace minute; the other one removes the
    // half-created owner while this one is looking at the users. Skipping
    // would bind the port on an empty workspace with registration open.
    const auth = await buildAuth();
    const leftover = await halfCreatedOwner(auth);
    afterGracePeriod();
    const context = await auth.$context;
    const findMany = context.adapter.findMany.bind(context.adapter);
    jest
      .spyOn(context.adapter, 'findMany')
      .mockImplementationOnce(async (...args: Parameters<typeof findMany>) => {
        await context.internalAdapter.deleteUser(leftover.id);
        return findMany(...args);
      });
    await seederFor(auth, OWNER).seeder.onApplicationBootstrap();

    expect(log).not.toHaveBeenCalledWith('Bootstrap owner skipped: workspace already has users');
    expect((await httpSignIn(auth, OWNER.email, OWNER.password)).status).toBe(200);
    expect((await httpSignUp(auth, 'visitor@example.com')).status).toBe(403);
  });

  it('fails startup when the only user is an owner without a password and another email', async () => {
    // A failed seed under an earlier AUTH_BOOTSTRAP_EMAIL: registration is
    // closed and nobody can sign in, so starting would serve a dead workspace.
    const auth = await buildAuth();
    const context = await auth.$context;
    const earlier = await context.internalAdapter.createUser(
      { email: 'earlier@example.com', name: 'Earlier', role: 'admin', isOwner: true },
      { method: 'email-password' },
    );
    afterGracePeriod();

    await expect(seederFor(auth, OWNER).seeder.onApplicationBootstrap()).rejects.toThrow(
      'Workspace owner earlier@example.com is the only user and has no password. It is not ' +
        'AUTH_BOOTSTRAP_EMAIL, so it is not replaced: set AUTH_BOOTSTRAP_EMAIL to ' +
        'earlier@example.com to have it created again, or, once no other process is still ' +
        'starting with that email, remove it from the database',
    );
    expect((await users(auth)).map((user) => user.id)).toEqual([earlier.id]);
  });

  it('does not count account rows left behind by deleted users', async () => {
    // Only SQL run outside the app, with foreign keys off, leaves these.
    const auth = await buildAuth();
    await halfCreatedOwner(auth);
    const context = await auth.$context;
    await context.internalAdapter.linkAccount({
      userId: 'deleted-user',
      providerId: 'credential',
      accountId: 'deleted-user',
    });
    afterGracePeriod();
    await seederFor(auth, OWNER).seeder.onApplicationBootstrap();

    expect(log).not.toHaveBeenCalledWith('Bootstrap owner skipped: workspace already has users');
    expect((await httpSignIn(auth, OWNER.email, OWNER.password)).status).toBe(200);
  });

  it('does not remove a half-created owner that gets its password while being checked', async () => {
    // Another replica finishes its sign-up between our read and our delete.
    const auth = await buildAuth();
    const leftover = await halfCreatedOwner(auth);
    afterGracePeriod();
    const context = await auth.$context;
    const findAccountByUserId = context.internalAdapter.findAccountByUserId.bind(
      context.internalAdapter,
    );
    jest
      .spyOn(context.internalAdapter, 'findAccountByUserId')
      .mockImplementationOnce(async (userId: string) => {
        await context.internalAdapter.linkAccount({
          userId: leftover.id,
          providerId: 'credential',
          accountId: leftover.id,
        });
        return findAccountByUserId(userId);
      });
    await seederFor(auth, OWNER).seeder.onApplicationBootstrap();

    expect((await users(auth)).map((user) => user.id)).toEqual([leftover.id]);
    expect(log).toHaveBeenCalledWith('Bootstrap owner skipped: workspace already has users');
  });

  it('fails startup, keeping the users, when no user can sign in', async () => {
    // Two processes with different bootstrap emails on Turso both stopped
    // between storing the user and storing its password. Registration is
    // closed and nobody can sign in, so starting would serve a dead workspace.
    const auth = await buildAuth();
    const context = await auth.$context;
    for (const email of ['a@example.com', 'b@example.com']) {
      await context.internalAdapter.createUser(
        { email, name: email, role: 'admin', isOwner: true },
        { method: 'email-password' },
      );
    }
    afterGracePeriod();

    await expect(seederFor(auth, OWNER).seeder.onApplicationBootstrap()).rejects.toThrow(
      'The workspace has users but none of them has a password or another way to sign in ' +
        '(a@example.com, b@example.com). Once no other process is still starting, remove them ' +
        'from the database and start again',
    );
    expect((await users(auth)).map((user) => user.email).sort()).toEqual([
      'a@example.com',
      'b@example.com',
    ]);
  });

  it('says there may be more users when it lists the most it reads', async () => {
    const auth = await buildAuth();
    const context = await auth.$context;
    for (const email of ['a@example.com', 'b@example.com', 'c@example.com', 'd@example.com']) {
      await context.internalAdapter.createUser(
        { email, name: email },
        { method: 'email-password' },
      );
    }

    await expect(seederFor(auth, OWNER).seeder.onApplicationBootstrap()).rejects.toThrow(
      /\((?:[a-d]@example\.com, ){3}and possibly others\)/,
    );
  });

  it('fails startup, keeping the user, when the only user is not an owner and cannot sign in', async () => {
    const auth = await buildAuth();
    const context = await auth.$context;
    const user = await context.internalAdapter.createUser(
      { email: OWNER.email, name: OWNER.name },
      { method: 'email-password' },
    );
    afterGracePeriod();

    await expect(seederFor(auth, OWNER).seeder.onApplicationBootstrap()).rejects.toThrow(
      /none of them has a password or another way to sign in \(owner@example\.com\)/,
    );
    expect((await users(auth)).map((stored) => stored.id)).toEqual([user.id]);
  });

  it('keeps the owner on restart, also one who signs in only with Google or GitHub', async () => {
    const auth = await buildAuth();
    const owner = await halfCreatedOwner(auth);
    const context = await auth.$context;
    await context.internalAdapter.linkAccount({
      userId: owner.id,
      providerId: 'google',
      accountId: 'g-owner',
    });
    afterGracePeriod();
    await seederFor(auth, OWNER).seeder.onApplicationBootstrap();
    await seederFor(auth, OWNER).seeder.onApplicationBootstrap();

    expect((await users(auth)).map((user) => user.id)).toEqual([owner.id]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('reports the sign-up error when reading the users after it fails', async () => {
    const auth = await buildAuth();
    const context = await auth.$context;
    const findMany = context.adapter.findMany.bind(context.adapter);
    jest
      .spyOn(context.adapter, 'findMany')
      .mockImplementationOnce(findMany)
      .mockRejectedValueOnce(new Error('database down'));
    jest
      .spyOn(auth.api, 'signUpEmail')
      .mockRejectedValueOnce(
        Object.assign(new Error(REGISTRATION_CLOSED), { body: { message: REGISTRATION_CLOSED } }),
      );

    await expect(seederFor(auth, OWNER).seeder.onApplicationBootstrap()).rejects.toThrow(
      /Registration is closed/,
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
      const other = await context.internalAdapter.createUser(
        { email: OWNER.email, name: 'Other process' },
        { method: 'email-password' },
      );
      await context.internalAdapter.linkAccount({
        userId: other.id,
        providerId: 'credential',
        accountId: other.id,
      });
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

  it('treats a unique-index failure after another process signed up as already seeded', async () => {
    // Both processes passed the sign-up hook; the other one finished first.
    const auth = await buildAuth();
    jest.spyOn(auth.api, 'signUpEmail').mockImplementationOnce(async () => {
      expect((await httpSignUp(auth, 'other-process@example.com')).status).toBe(200);
      throw Object.assign(new Error('Failed to create user'), {
        body: { code: 'FAILED_TO_CREATE_USER' },
      });
    });
    const { seeder, activity } = seederFor(auth, OWNER);
    await seeder.onApplicationBootstrap();

    expect((await users(auth)).map((user) => user.email)).toEqual(['other-process@example.com']);
    expect(activity).toEqual([]);
    expect(log).toHaveBeenCalledWith('Bootstrap owner skipped: workspace already has users');
  });
});
