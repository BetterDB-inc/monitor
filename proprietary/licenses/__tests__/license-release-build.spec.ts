import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { generateKeyPairSync } from 'crypto';
import * as fs from 'fs';
import * as jwt from 'jsonwebtoken';
import { LicenseService } from '../license.service';
import { Feature, Tier } from '../types';

const mockBuild = { release: true };
jest.mock('../build-flags', () => ({
  get RELEASE_BUILD() {
    return mockBuild.release;
  },
}));

const mockKeyState: { keys: Record<string, string> } = { keys: {} };
jest.mock('../license-signing-keys', () => ({
  get LICENSE_SIGNING_PUBLIC_KEYS() {
    return mockKeyState.keys;
  },
}));

jest.mock('fs', () => {
  const actual = jest.requireActual('fs');
  return {
    ...actual,
    readFileSync: jest.fn(actual.readFileSync),
    writeFileSync: jest.fn(),
    mkdirSync: jest.fn(),
    unlinkSync: jest.fn(),
  };
});

describe('LicenseService in a release build', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  mockKeyState.keys = { 'lic-test': publicKey };

  const originalEnv = process.env;
  let mockFetch: jest.SpyInstance;
  let files: Record<string, string>;

  const signToken = (payload: Record<string, unknown> = {}) =>
    jwt.sign(
      { tier: Tier.pro, instanceLimit: 3, mode: 'online', customer: { name: 'Test', email: 'ops@example.com' }, ...payload },
      privateKey,
      { algorithm: 'RS256', issuer: 'betterdb-entitlement', subject: 'license-1', keyid: 'lic-test', jwtid: 'jti-1', expiresIn: '7d' },
    );

  const response = (data: Record<string, unknown>) => ({
    ok: true,
    status: 200,
    json: jest.fn().mockResolvedValue(data),
  });

  const createService = async (): Promise<LicenseService> => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        LicenseService,
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: 'TELEMETRY_CLIENT', useValue: { capture: jest.fn() } },
      ],
    }).compile();
    return module.get<LicenseService>(LicenseService);
  };

  // A paid answer without a token sits in the cache and its TTL has run out, so the
  // next check goes to the server, which cannot be reached.
  const seedUnsignedPaidCache = (service: LicenseService) => {
    const internals = service as unknown as {
      cache: { response: Record<string, unknown>; cachedAt: number } | null;
      cacheTtlMs: number;
    };
    internals.cacheTtlMs = 0;
    internals.cache = {
      response: { valid: true, tier: Tier.pro, features: [], expiresAt: null },
      cachedAt: Date.now(),
    };
  };

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.BETTERDB_OFFLINE_LICENSE;
    delete process.env.BETTERDB_OFFLINE_LICENSE_FILE;
    process.env.LICENSE_ALLOW_UNSIGNED = 'true';
    process.env.BETTERDB_LICENSE_KEY = 'valid-license-key-12345';
    mockBuild.release = true;

    files = {};
    (fs.readFileSync as jest.Mock).mockImplementation((path: unknown) => {
      const match = Object.keys(files).find((suffix) => String(path).endsWith(suffix));
      if (match === undefined) {
        throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
      }
      return files[match];
    });
    (fs.writeFileSync as jest.Mock).mockImplementation((path: unknown, data: unknown) => {
      files[String(path).split('/').pop() as string] = String(data);
    });
    mockFetch = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    process.env = originalEnv;
    mockFetch.mockRestore();
    (fs.readFileSync as jest.Mock).mockReset();
    (fs.writeFileSync as jest.Mock).mockReset();
  });

  it('refuses an unsigned paid answer although LICENSE_ALLOW_UNSIGNED is true', async () => {
    mockFetch.mockResolvedValue(response({ valid: true, tier: 'pro', expiresAt: null }));

    const service = await createService();
    const result = await service.validateLicense();

    expect(result.tier).toBe(Tier.community);
  });

  it('gives an error that does not mention LICENSE_ALLOW_UNSIGNED', async () => {
    mockFetch.mockResolvedValue(response({ valid: true, tier: 'pro', expiresAt: null }));

    const service = await createService();
    const result = await service.activateLicenseKey('valid-license-key-12345');

    expect(result.tier).toBe(Tier.community);
    expect(result.error).toBe('Entitlement server did not return a signed token');
    expect(JSON.stringify(result)).not.toContain('LICENSE_ALLOW_UNSIGNED');
  });

  it('grants nothing for an unsigned answer that is not valid but names a paid tier', async () => {
    mockFetch.mockResolvedValue(response({ valid: false, tier: 'enterprise', expiresAt: null }));

    const service = await createService();
    const result = await service.validateLicense();

    expect(result.tier).toBe(Tier.community);
    expect(service.getLicenseTier()).toBe(Tier.community);
    expect(service.hasFeature(Feature.KEY_ANALYTICS)).toBe(false);
  });

  it('grants nothing for such an answer on refresh', async () => {
    mockFetch.mockResolvedValue(response({ valid: false, tier: 'pro', expiresAt: null }));

    const service = await createService();
    await service.refreshLicense();

    expect(service.getLicenseTier()).toBe(Tier.community);
    expect(service.hasFeature(Feature.KEY_ANALYTICS)).toBe(false);
  });

  it('does not fall back to an unsigned paid answer when the server is unreachable', async () => {
    mockFetch.mockRejectedValue(new Error('Network error'));

    const service = await createService();
    seedUnsignedPaidCache(service);
    const result = await service.validateLicense();

    expect(result.tier).toBe(Tier.community);
  });

  it('still accepts a signed paid answer', async () => {
    mockFetch.mockResolvedValue(response({ valid: true, tier: 'pro', expiresAt: null, token: signToken() }));

    const service = await createService();
    const result = await service.validateLicense();

    expect(result.tier).toBe(Tier.pro);
  });

  it('still accepts an offline license', async () => {
    delete process.env.BETTERDB_LICENSE_KEY;
    process.env.BETTERDB_OFFLINE_LICENSE = signToken({ mode: 'offline', tier: Tier.enterprise });

    const service = await createService();
    await service.onModuleInit();
    const result = await service.validateLicense();

    expect(result.tier).toBe(Tier.enterprise);
    expect(service.getLicenseSource()).toBe('offline-token');
    service.onModuleDestroy();
  });

  describe('when run from source', () => {
    beforeEach(() => {
      mockBuild.release = false;
    });

    it('accepts an unsigned paid answer with LICENSE_ALLOW_UNSIGNED=true', async () => {
      mockFetch.mockResolvedValue(response({ valid: true, tier: 'pro', expiresAt: null }));

      const service = await createService();
      const result = await service.validateLicense();

      expect(result.tier).toBe(Tier.pro);
    });

    it('grants nothing for an unsigned answer that is not valid, even with LICENSE_ALLOW_UNSIGNED=true', async () => {
      mockFetch.mockResolvedValue(response({ valid: false, tier: 'enterprise', expiresAt: null }));

      const service = await createService();
      const result = await service.validateLicense();

      expect(result.tier).toBe(Tier.community);
      expect(service.hasFeature(Feature.KEY_ANALYTICS)).toBe(false);
    });

    it('falls back to the unsigned paid answer when the server is unreachable', async () => {
      mockFetch.mockRejectedValue(new Error('Network error'));

      const service = await createService();
      seedUnsignedPaidCache(service);
      const result = await service.validateLicense();

      expect(result.tier).toBe(Tier.pro);
    });
  });
});
