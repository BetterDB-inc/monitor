import { isCveEnabled } from '../cve.constants';

describe('isCveEnabled', () => {
  const env = (cveEnabled?: string): NodeJS.ProcessEnv => {
    const next: NodeJS.ProcessEnv = { NODE_ENV: 'production' };

    if (cveEnabled !== undefined) {
      next.CVE_ENABLED = cveEnabled;
    }

    return next;
  };

  it('stays on when nothing is configured', () => {
    expect(isCveEnabled(env())).toBe(true);
  });

  it('stays off under NODE_ENV=test', () => {
    expect(isCveEnabled({ NODE_ENV: 'test' })).toBe(false);
  });

  it('honors an explicit setting over the air-gapped default', () => {
    expect(isCveEnabled(env('true'), true)).toBe(true);
    expect(isCveEnabled(env('false'), true)).toBe(false);
    expect(isCveEnabled(env('false'))).toBe(false);
  });

  it('stays off for an air-gapped license when CVE_ENABLED is unset', () => {
    expect(isCveEnabled(env(), true)).toBe(false);
  });
});
