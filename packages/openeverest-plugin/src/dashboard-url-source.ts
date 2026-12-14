import type { SettingsView } from './api';

const LABELS: Record<SettingsView['dashboardUrlSource'], string | null> = {
  configured: 'set in settings',
  derived: 'derived from the agent URL',
  rejected: 'configured value ignored, not a plain http(s) URL; derived from the agent URL instead, see the plugin log',
  none: null,
};

const LABELS_WITHOUT_URL: Record<SettingsView['dashboardUrlSource'], string | null> = {
  configured: null,
  derived: null,
  rejected: 'configured value ignored, not a plain http(s) URL; see the plugin log',
  none: null,
};

export const dashboardUrlSourceLabel = (
  source: SettingsView['dashboardUrlSource'],
  dashboardUrl: string | null,
): string | null => (dashboardUrl ? LABELS : LABELS_WITHOUT_URL)[source];
