import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ActivityService } from '../activity/activity.service';
import { readEnvOrFile } from '../config/env-file';
import { UsageTelemetryService } from '../telemetry/usage-telemetry.service';
import { BootstrapLock } from './bootstrap-lock';
import { BETTER_AUTH, countUsers } from './better-auth.factory';
import type { BetterAuthInstance } from './better-auth.factory';

export const BOOTSTRAP_OWNER = 'BOOTSTRAP_OWNER';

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
    if ((await countUsers(this.auth)) > 0) {
      this.logSkipped();
      return;
    }
    let created: { token: string | null; user: { id: string } };
    try {
      created = await this.auth.api.signUpEmail({
        body: { email: owner.email, password: owner.password, name: owner.name },
      });
    } catch (error) {
      // Another process sharing the database may have created the first user
      // between the count and the sign-up; its sign-up hook then refuses ours.
      if ((await countUsers(this.auth)) > 0) {
        this.logSkipped();
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Bootstrap owner not created: ${message}`, { cause: error });
    }
    // Sign-up signs the new user in; nobody holds that session, so drop it.
    if (created.token !== null) {
      const context = await this.auth.$context;
      await context.internalAdapter.deleteSession(created.token);
    }
    this.logger.log(`Bootstrap owner created: ${owner.email}`);
    await this.activity.record({
      actor: { userId: created.user.id, email: owner.email, via: 'system', tokenId: null },
      action: 'auth.bootstrap',
      statusCode: 201,
      ip: '',
    });
    void this.telemetry.trackWorkspaceFirstRegister({ method: 'bootstrap' });
  }

  private logSkipped(): void {
    this.logger.log('Bootstrap owner skipped: workspace already has users');
  }
}
