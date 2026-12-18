import { WebhookEventType } from './types';

/**
 * Edge-triggered events that open a condition, mapped to the event that
 * closes it. Consumers that track open incidents (PagerDuty resolve, alert
 * suppression replay) key off this single table so the pairs cannot drift.
 */
export const WEBHOOK_RESOLVING_EVENT: Readonly<Partial<Record<WebhookEventType, WebhookEventType>>> = {
  [WebhookEventType.INSTANCE_DOWN]: WebhookEventType.INSTANCE_UP,
  [WebhookEventType.WRITES_REJECTED]: WebhookEventType.WRITES_RECOVERED,
  [WebhookEventType.FAILOVER_STARTED]: WebhookEventType.FAILOVER_COMPLETED,
  [WebhookEventType.REPLICATION_DIVERGENCE]: WebhookEventType.REPLICATION_RECOVERED,
};

const OPENING_EVENT_BY_RESOLVER: ReadonlyMap<WebhookEventType, WebhookEventType> = new Map(
  (Object.entries(WEBHOOK_RESOLVING_EVENT) as Array<[WebhookEventType, WebhookEventType]>).map(
    ([opening, resolving]) => [resolving, opening],
  ),
);

/** The event that closes `event`, or undefined when `event` does not open a condition. */
export function resolvingEventFor(event: WebhookEventType): WebhookEventType | undefined {
  return WEBHOOK_RESOLVING_EVENT[event];
}

/** The event that `event` closes, or undefined when `event` is not a resolver. */
export function openingEventFor(event: WebhookEventType): WebhookEventType | undefined {
  return OPENING_EVENT_BY_RESOLVER.get(event);
}

/**
 * Payload field that tells two instances of the same condition apart on one
 * connection. Divergence is announced once per replica, so each replica is
 * its own incident: one replica's recovery must not close another's opener.
 * Shared by the open/resolve pair, so opener and resolver key the same way.
 */
export const LIFECYCLE_SUBJECT_FIELD: Readonly<Partial<Record<WebhookEventType, string>>> = {
  [WebhookEventType.REPLICATION_DIVERGENCE]: 'replica',
  [WebhookEventType.REPLICATION_RECOVERED]: 'replica',
};

/** The subject of one lifecycle event ('' when the event has none). */
export function lifecycleSubject(event: WebhookEventType, data: Record<string, unknown> | undefined): string {
  const field = LIFECYCLE_SUBJECT_FIELD[event];
  if (field === undefined) return '';
  const value = data?.[field];
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}
