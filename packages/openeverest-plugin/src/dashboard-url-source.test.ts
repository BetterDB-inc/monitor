import { describe, expect, it } from 'vitest';
import { dashboardUrlSourceLabel } from './dashboard-url-source';

describe('dashboardUrlSourceLabel', () => {
  it('says the dashboard URL was set in the settings', () => {
    expect(dashboardUrlSourceLabel('configured')).toBe('set in settings');
  });

  it('says the dashboard URL was derived from the agent URL', () => {
    expect(dashboardUrlSourceLabel('derived')).toBe('derived from the agent URL');
  });

  it('says a configured value was ignored and where to look', () => {
    expect(dashboardUrlSourceLabel('rejected')).toBe(
      'configured value ignored, not a plain http(s) URL; derived from the agent URL instead, see the plugin log',
    );
  });

  it('has nothing to say while BetterDB is not configured', () => {
    expect(dashboardUrlSourceLabel('none')).toBeNull();
  });
});
