import { describe, expect, it } from 'vitest';
import { dashboardUrlSourceLabel } from './dashboard-url-source';

describe('dashboardUrlSourceLabel', () => {
  it('says the dashboard URL was set in the settings', () => {
    expect(dashboardUrlSourceLabel('configured', 'https://monitor.example/')).toBe('set in settings');
  });

  it('says the dashboard URL was derived from the agent URL', () => {
    expect(dashboardUrlSourceLabel('derived', 'https://monitor.example/')).toBe('derived from the agent URL');
  });

  it('says a configured value was ignored and where to look', () => {
    expect(dashboardUrlSourceLabel('rejected', 'https://monitor.example/')).toBe(
      'configured value ignored, not a plain http(s) URL; derived from the agent URL instead, see the plugin log',
    );
  });

  it('has nothing to say while BetterDB is not configured', () => {
    expect(dashboardUrlSourceLabel('none', null)).toBeNull();
  });

  it('does not claim a derived URL when none could be derived', () => {
    expect(dashboardUrlSourceLabel('derived', null)).toBeNull();
  });

  it('still says a configured value was ignored when no URL could be derived', () => {
    expect(dashboardUrlSourceLabel('rejected', null)).toBe('configured value ignored, not a plain http(s) URL; see the plugin log');
  });
});
