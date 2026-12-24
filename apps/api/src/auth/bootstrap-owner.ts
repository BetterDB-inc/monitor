import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ActivityService } from '../activity/activity.service';
import { readEnvOrFile } from '../config/env-file';
import { UsageTelemetryService } from '../telemetry/usage-telemetry.service';
import { BootstrapLock } from './bootstrap-lock';
import { BETTER_AUTH, REGISTRATION_CLOSED } from './better-auth.factory';
import type { BetterAuthInstance } from './better-auth.factory';

export const BOOTSTRAP_OWNER = 'BOOTSTRAP_OWNER';

// The refusals sign-up gives when the first user already exists: the
// factory's sign-up hook, a duplicate email, or the unique index on email
// when both processes passed the hook at once.
const RACE_REFUSAL_CODES = new Set([
  'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL',
  'FAILED_TO_CREATE_USER',
]);

// Users read to decide; the error for a workspace nobody can sign in to
// lists at most this many.
const LISTED_USERS = 3;

// A half-created owner younger than this may be another process's sign-up
// between its two writes, so it is not removed yet.
const HALF_CREATED_GRACE_MS = 60_000;

type UsersState =
  | { kind: 'empty' }
  | { kind: 'seeded' }
  | { kind: 'half-created'; owner: StoredUser }
  | { kind: 'locked'; users: StoredUser[] };

interface StoredUser {
  id: string;
  email: string;
  isOwner?: boolean;
  createdAt: Date | string;
}

export interface BootstrapOwner {
  email: string;
  password: string;
  name: string;
}

/**
 * The owner to seed from AUTH_BOOTSTRAP_*, or null when none is configured.
 * env.schema.ts has already checked that email and password come as a pair;
 * this reads the _FILE forms and throws when a file cannot be read.
 */
export function resolveBootstrapOwner(env: NodeJS.ProcessEnv): BootstrapOwner | null {
  const email = readEnvOrFile(env, 'AUTH_BOOTSTRAP_EMAIL');
  const password = readEnvOrFile(env, 'AUTH_BOOTSTRAP_PASSWORD');
  if (email === undefined || password === undefined) {
    return null;
  }
  const name = env.AUTH_BOOTSTRAP_NAME || email.split('@')[0];
  return { email, password, name };
}

/**
 * Seeds the workspace owner once, before the HTTP port is bound, so a routed
 * install never has a window where the first visitor claims it. It goes
 * through Better Auth's own sign-up, whose hooks make the first user an admin
 * owner. With users already present it does nothing: the variables are a seed,
 * not a sync, so changing them later neither rotates nor recreates anything.
 */
@Injectable()
export class BootstrapOwnerSeeder implements OnApplicationBootstrap {
  private readonly logger = new Logger(BootstrapOwnerSeeder.name);

  constructor(
    @Inject(BETTER_AUTH) private readonly auth: BetterAuthInstance,
    private readonly bootstrapLock: BootstrapLock,
    private readonly activity: ActivityService,
    private readonly telemetry: UsageTelemetryService,
    @Inject(BOOTSTRAP_OWNER) private readonly owner: BootstrapOwner | null,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const owner = this.owner;
    if (owner === null) {
      return;
    }
    await this.bootstrapLock.run(() => {
      return this.seed(owner);
    });
  }

  private async seed(owner: BootstrapOwner): Promise<void> {
    const workspace = await this.inspectUsers();
    if (workspace.kind === 'seeded') {
      this.logSkipped();
      return;
    }
    if (workspace.kind === 'locked') {
      throw new Error(
        'The workspace has users but none of them has a password or another way to sign in ' +
          `(${listUsers(workspace.users)}). Once no other process is ` +
          'still starting, remove them from the database and start again',
      );
    }
    if (workspace.kind === 'half-created') {
      await this.removeHalfCreatedOwner(owner, workspace.owner);
    }
    let created: { token: string | null; user: { id: string; email: string } };
    try {
      created = await this.auth.api.signUpEmail({
        body: { email: owner.email, password: owner.password, name: owner.name },
      });
    } catch (error) {
      if (await this.lostRace(error)) {
        this.logger.warn(`Bootstrap owner not created: ${errorMessage(error)}`);
        this.logSkipped();
        return;
      }
      throw new Error(
        `Bootstrap owner not created from AUTH_BOOTSTRAP_EMAIL and AUTH_BOOTSTRAP_PASSWORD: ${errorMessage(error)}`,
        { cause: error },
      );
    }
    // Better Auth stores the email lowercased; report what it stored.
    const email = created.user.email;
    // Sign-up signs the new user in; nobody holds that session, so drop it.
    // The owner exists by now, so a failure here must not fail startup.
    if (created.token !== null) {
      try {
        const context = await this.auth.$context;
        await context.internalAdapter.deleteSession(created.token);
      } catch (error) {
        this.logger.warn(`Bootstrap owner's sign-up session not deleted: ${errorMessage(error)}`);
      }
    }
    this.logger.log(`Bootstrap owner created: ${email}`);
    await this.activity.record({
      actor: { userId: created.user.id, email, via: 'system', tokenId: null },
      action: 'auth.bootstrap',
      statusCode: 201,
      ip: '',
    });
    void this.telemetry.trackWorkspaceFirstRegister({ method: 'bootstrap' });
  }

  /**
   * Another process sharing the database may create the first user between
   * our read of the users and our sign-up. Its sign-up hook then refuses ours, or the
   * email turns out to be taken. Only those refusals count, and only when the
   * owner they left is complete: a half-created one (ours, or one another
   * process is still writing) fails startup, and a later start sorts it out.
   * Any other error fails startup too.
   */
  private async lostRace(error: unknown): Promise<boolean> {
    if (isRaceRefusal(error) === false) {
      return false;
    }
    try {
      return (await this.inspectUsers()).kind === 'seeded';
    } catch {
      return false;
    }
  }

  /**
   * Whether the workspace already has a user who can sign in, decided from a
   * single read of the users so a concurrent change cannot make it skip on an
   * empty workspace. Sign-up stores the user and then its password; on storage
   * without transactions (Turso) the second write can fail, or an insert can
   * land although it reported an error, leaving an owner with no password who
   * still closes registration. A workspace where no user has an account row
   * (a password or a Google or GitHub link) is not seeded: a sole owner like
   * that may be removed and seeded again, anything else fails startup and is
   * left for the operator. Users who cannot sign in next to one who can are
   * left alone.
   */
  private async inspectUsers(): Promise<UsersState> {
    const context = await this.auth.$context;
    const users = await context.adapter.findMany<StoredUser>({
      model: 'user',
      limit: LISTED_USERS,
    });
    if (users.length === 0) {
      return { kind: 'empty' };
    }
    // When the read holds every user, count only their accounts, so rows left
    // behind by deleted users do not make a dead workspace look seeded.
    const accounts = await context.adapter.count({
      model: 'account',
      where:
        users.length < LISTED_USERS
          ? [{ field: 'userId', operator: 'in', value: users.map((user) => user.id) }]
          : undefined,
    });
    if (accounts > 0) {
      return { kind: 'seeded' };
    }
    if (users.length === 1 && users[0].isOwner === true) {
      return { kind: 'half-created', owner: users[0] };
    }
    return { kind: 'locked', users };
  }

  /**
   * Removes the bootstrap owner a failed start left half-created, once it is
   * old enough not to be another process's sign-up still in progress, so
   * seeding runs again. Otherwise startup fails and says why.
   */
  private async removeHalfCreatedOwner(owner: BootstrapOwner, found: StoredUser): Promise<void> {
    if (found.email !== owner.email.toLowerCase()) {
      throw new Error(
        `Workspace owner ${found.email} is the only user and has no password. It is not ` +
          `AUTH_BOOTSTRAP_EMAIL, so it is not replaced: set AUTH_BOOTSTRAP_EMAIL to ${found.email} ` +
          'to have it created again, or, once no other process is still starting with that ' +
          'email, remove it from the database',
      );
    }
    const removableAt = new Date(found.createdAt).getTime() + HALF_CREATED_GRACE_MS;
    if (Date.now() < removableAt) {
      throw new Error(
        `Bootstrap owner ${found.email} has no password yet: a sign-up failed part-way, or ` +
          'another process is still finishing one. The first start after ' +
          `${new Date(removableAt).toISOString()} removes it and creates it again`,
      );
    }
    const context = await this.auth.$context;
    // Another replica may have stored the password since the read; then its
    // sign-up stands, ours is refused, and the race fallback skips.
    if ((await context.internalAdapter.findAccountByUserId(found.id)).length > 0) {
      return;
    }
    await context.internalAdapter.deleteUser(found.id);
    this.logger.warn(`Removed half-created bootstrap owner ${found.email}: it had no password`);
  }

  private logSkipped(): void {
    this.logger.log('Bootstrap owner skipped: workspace already has users');
  }
}

function listUsers(users: StoredUser[]): string {
  const emails = users.map((user) => user.email).join(', ');
  return users.length < LISTED_USERS ? emails : `${emails}, and possibly others`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Better Auth's APIError comes from its ESM build, so check its shape rather
// than its class.
function isRaceRefusal(error: unknown): boolean {
  const body = (error as { body?: { code?: unknown; message?: unknown } } | null)?.body;
  if (body === undefined || body === null) {
    return false;
  }
  if (typeof body.code === 'string' && RACE_REFUSAL_CODES.has(body.code)) {
    return true;
  }
  return body.message === REGISTRATION_CLOSED;
}
