import { WebhookPayloadFormat } from '@betterdb/shared';

export const FORMAT_LABELS: Record<WebhookPayloadFormat, string> = {
  [WebhookPayloadFormat.GENERIC]: 'Generic JSON',
  [WebhookPayloadFormat.SLACK]: 'Slack (Block Kit)',
  [WebhookPayloadFormat.DISCORD]: 'Discord (embed)',
  [WebhookPayloadFormat.PAGERDUTY]: 'PagerDuty (Events API v2)',
  [WebhookPayloadFormat.TEAMS]: 'Microsoft Teams (Workflows)',
  [WebhookPayloadFormat.GOOGLE_CHAT]: 'Google Chat (card)',
};

/** Display name of a webhook's format; webhooks without one are generic. */
export function formatLabel(format?: WebhookPayloadFormat): string {
  return FORMAT_LABELS[format ?? WebhookPayloadFormat.GENERIC];
}
