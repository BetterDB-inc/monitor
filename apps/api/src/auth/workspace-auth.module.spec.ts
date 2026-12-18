import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Logger } from '@nestjs/common';
import { boot } from '../../test/boot-workspace-auth';
import { ActorResolver } from './actor-resolver';

describe('WorkspaceAuthModule', () => {
  afterEach(() => {
    delete process.env.WORKSPACE_DISABLED;
    delete process.env.CLOUD_MODE;
    delete process.env.AUTH_BOOTSTRAP_EMAIL_FILE;
    delete process.env.AUTH_BOOTSTRAP_PASSWORD_FILE;
  });

  it('mounts nothing but the guard when disabled', async () => {
    const app = await boot({ WORKSPACE_DISABLED: 'true', STORAGE_TYPE: 'memory' });
    expect((await app.inject({ method: 'GET', url: '/auth/get-session' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/workspace/me' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/agent-tokens' })).statusCode).toBe(404);
    const status = await app.inject({ method: 'GET', url: '/system/workspace' });
    expect(status.json()).toEqual({
      mode: 'disabled',
      enabled: false,
      bootstrapped: false,
      broker: false,
    });
    await app.close();
  });

  it('mounts auth and workspace routes when enabled', async () => {
    const app = await boot({
      WORKSPACE_DISABLED: undefined,
      STORAGE_TYPE: 'memory',
      AUTH_SECRET: 's'.repeat(40),
    });
    expect((await app.inject({ method: 'GET', url: '/auth/get-session' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/workspace/me' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/agent-tokens' })).statusCode).toBe(401);
    const status = await app.inject({ method: 'GET', url: '/system/workspace' });
    expect(status.json()).toEqual({
      mode: 'self-hosted',
      enabled: true,
      bootstrapped: false,
      broker: true,
    });
    await app.close();
  });

  it('boots when BETTERDB_DATA_DIR is set to an empty string', async () => {
    const previous = process.env.BETTERDB_DATA_DIR;
    const previousCwd = process.cwd();
    const cwd = realpathSync(mkdtempSync(join(previous || tmpdir(), 'workspace-auth-cwd-')));
    process.chdir(cwd);
    process.env.BETTERDB_DATA_DIR = '';
    try {
      await jest.isolateModulesAsync(async () => {
        const isolated = await import('../../test/boot-workspace-auth');
        const app = await isolated.boot({
          WORKSPACE_DISABLED: undefined,
          STORAGE_TYPE: 'memory',
          AUTH_SECRET: undefined,
        });
        const response = await app.inject({ method: 'GET', url: '/auth/get-session' });
        expect(response.statusCode).toBe(200);
        await app.close();
      });
      expect(existsSync(join(cwd, 'data', 'auth-secret'))).toBe(true);
    } finally {
      process.chdir(previousCwd);
      if (previous === undefined) {
        delete process.env.BETTERDB_DATA_DIR;
      } else {
        process.env.BETTERDB_DATA_DIR = previous;
      }
    }
  });

  it('warns once that memory storage loses users and sessions on restart', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {
      return undefined;
    });
    try {
      const app = await boot({
        WORKSPACE_DISABLED: undefined,
        STORAGE_TYPE: 'memory',
        AUTH_SECRET: 's'.repeat(40),
      });
      expect(warn).toHaveBeenCalledWith(
        'STORAGE_TYPE=memory: users and sessions are lost on restart; every restart returns to the register screen',
      );
      await app.close();
    } finally {
      warn.mockRestore();
    }
  });

  it('signs out through the public auth path and then rejects workspace/me', async () => {
    const app = await boot({
      WORKSPACE_DISABLED: undefined,
      STORAGE_TYPE: 'memory',
      AUTH_SECRET: 's'.repeat(40),
    });
    const signUp = await app.inject({
      method: 'POST',
      url: '/auth/sign-up/email',
      headers: { 'content-type': 'application/json', origin: 'http://localhost:5173' },
      payload: { email: 'owner@example.com', password: 'correct horse battery', name: 'Owner' },
    });
    expect(signUp.statusCode).toBe(200);
    const cookie = signUp.headers['set-cookie'];
    const cookieHeader = Array.isArray(cookie) ? cookie[0].split(';')[0] : cookie?.split(';')[0];

    const signOut = await app.inject({
      method: 'POST',
      url: '/auth/sign-out',
      headers: { cookie: cookieHeader ?? '', origin: 'http://localhost:5173' },
    });
    expect(signOut.statusCode).toBe(200);

    const me = await app.inject({
      method: 'GET',
      url: '/workspace/me',
      headers: { cookie: cookieHeader ?? '' },
    });
    expect(me.statusCode).toBe(401);
    await app.close();
  });

  it('starts already bootstrapped from AUTH_BOOTSTRAP_*_FILE, with sign-up closed', async () => {
    const secrets = mkdtempSync(join(tmpdir(), 'bootstrap-owner-'));
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {
      return undefined;
    });
    try {
      writeFileSync(join(secrets, 'email'), 'owner@example.com\n');
      writeFileSync(join(secrets, 'password'), 'correct horse battery\n');
      const app = await boot({
        WORKSPACE_DISABLED: undefined,
        STORAGE_TYPE: 'memory',
        AUTH_SECRET: 's'.repeat(40),
        AUTH_BOOTSTRAP_EMAIL_FILE: join(secrets, 'email'),
        AUTH_BOOTSTRAP_PASSWORD_FILE: join(secrets, 'password'),
      });
      const headers = { 'content-type': 'application/json', origin: 'http://localhost:5173' };

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('every restart creates the owner again from AUTH_BOOTSTRAP_*'),
      );
      const status = await app.inject({ method: 'GET', url: '/system/workspace' });
      expect(status.json()).toMatchObject({ mode: 'self-hosted', bootstrapped: true });
      const signUp = await app.inject({
        method: 'POST',
        url: '/auth/sign-up/email',
        headers,
        payload: { email: 'stranger@example.com', password: 'correct horse battery', name: 'X' },
      });
      expect(signUp.statusCode).toBe(403);
      expect(signUp.body).toContain('Registration is closed');
      const signIn = await app.inject({
        method: 'POST',
        url: '/auth/sign-in/email',
        headers,
        payload: { email: 'owner@example.com', password: 'correct horse battery' },
      });
      expect(signIn.statusCode).toBe(200);

      // docs/user-control.md tells the owner to change the seeded password
      // through this endpoint; there is no screen for it.
      const cookie = signIn.headers['set-cookie'];
      const session = Array.isArray(cookie) ? cookie[0].split(';')[0] : cookie?.split(';')[0];
      const change = await app.inject({
        method: 'POST',
        url: '/auth/change-password',
        headers: { ...headers, cookie: session ?? '' },
        payload: {
          currentPassword: 'correct horse battery',
          newPassword: 'a brand new passphrase',
          revokeOtherSessions: true,
        },
      });
      expect(change.statusCode).toBe(200);
      const signInAgain = await app.inject({
        method: 'POST',
        url: '/auth/sign-in/email',
        headers,
        payload: { email: 'owner@example.com', password: 'a brand new passphrase' },
      });
      expect(signInAgain.statusCode).toBe(200);
      await app.close();
    } finally {
      warn.mockRestore();
      rmSync(secrets, { recursive: true, force: true });
    }
  });

  it('provides ActorResolver from the module when disabled', async () => {
    const app = await boot({ WORKSPACE_DISABLED: 'true', STORAGE_TYPE: 'memory' });
    expect(app.get(ActorResolver).isEnabled()).toBe(false);
    await app.close();
  });
});
