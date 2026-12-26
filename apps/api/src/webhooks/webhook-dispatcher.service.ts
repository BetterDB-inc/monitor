import { Injectable, Inject, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LRUCache } from 'lru-cache';
import type {
  Webhook,
  WebhookDelivery,
  WebhookPayload,
  WebhookEventType,
  WebhookThresholds,
} from '@betterdb/shared';
import { WebhookPayloadFormat } from '@betterdb/shared';
import {
  DeliveryStatus,
  getDeliveryConfig,
  getAlertConfig,
  getThreshold,
  DEFAULT_DELIVERY_CONFIG,
  DEFAULT_ALERT_CONFIG,
} from '@betterdb/shared';
import { StoragePort } from '../common/interfaces/storage-port.interface';
import { WebhooksService } from './webhooks.service';
import { ConnectionRegistry } from '../connections/connection-registry.service';
import { formatWebhookBody, pagerDutyTestEvent, renderWebhookRequest } from './webhook-payload-formatter';
import {
  PAGERDUTY_OPENERS_WITH_RESOLVER,
  incidentAction,
  incidentDedupKey,
  redactRoutingKey,
} from './webhook-incident';
import { RATE_LIMIT_MAX_DELAY_MS, RATE_LIMIT_MAX_WINDOW_MS, parseRetryAfterMs } from './retry-after';
import { assertConnectableIpLiteral, BlockedAddressError, guardedLookup } from '../common/utils/outbound-url-guard';
import { pinnedRequest } from '../common/utils/pinned-request';
import { webhookNetworkPolicy } from './webhook-network-policy';

interface AlertState {
  fired: boolean;
  firedAt: number;
  value: number;
}

interface PendingEvent extends DispatchFilter {
  sequence: number;
  eventType: WebhookEventType;
  data: Record<string, unknown>;
  connectionId?: string;
  timestamp: number;
  payloads: Map<string, WebhookPayload>;
  pendingWebhookIds: Set<string> | null;
  unconfirmedWebhookIds: Set<string>;
  /** Set on a fan-out that has not looked up its webhooks yet; see dispatchScopedCopies. */
  expand?: () => Promise<ExpandedEvent[]>;
}

interface ExpandedEvent {
  event: PendingEvent;
  webhooks: Webhook[];
}

export interface DispatchFilter {
  skip?: (webhook: Webhook) => boolean;
  onDelivered?: (webhookId: string) => void;
}

const STORAGE_UNAVAILABLE = 'storage-unavailable' as const;

@Injectable()
export class WebhookDispatcherService implements OnModuleDestroy {
  private readonly logger = new Logger(WebhookDispatcherService.name);
  private readonly STORAGE_RETRY_BUFFER_MAX_EVENTS = 1000;
  private readonly STORAGE_RETRY_INITIAL_DELAY_MS = 1_000;
  private readonly STORAGE_RETRY_MAX_DELAY_MS = 60_000;
  private readonly UNCONFIRMED_DELIVERY_LOOKBACK = 100;
  private readonly PAGERDUTY_DELIVERED_MAX_ENTRIES = 10_000;
  private readonly PAGERDUTY_DELIVERED_SCAN_PAGE = 100;
  // 2000 rows covers a burst far larger than the retry window (retries are
  // dead-lettered within the policy's max delay).
  private readonly PAGERDUTY_DELIVERED_SCAN_MAX = 2000;
  // `${webhookId}|${action}|${dedupKey}` -> payload.timestamp of the latest delivered event
  private readonly pagerDutyDeliveredAt = new Map<string, number>();
  // `${webhookId}|${dedupKey}` -> tail of the serialized send chain for that incident
  private readonly pagerDutyChains = new Map<string, Promise<unknown>>();
  private storageRetryBuffer: PendingEvent[] = [];
  private inFlightEvent: PendingEvent | null = null;
  private readonly inFlightDirectDispatches = new Set<Promise<boolean>>();
  private readonly blockedWebhookIds = new Set<string>();
  private nextEventSequence = 0;
  private flushing = false;
  private flushTimer: NodeJS.Timeout | null = null;
  private consecutiveFlushFailures = 0;
  private droppedEventCount = 0;
  private destroyed = false;
  private readonly DEFAULT_REQUEST_TIMEOUT_MS: number;
  private readonly BLOCKED_HEADERS = [
    'host',
    'content-length',
    'transfer-encoding',
    'connection',
    'upgrade',
  ];

  // Alert hysteresis configuration (default, can be overridden per-webhook)
  // 10% hysteresis prevents alert flapping - e.g., for 90% threshold:
  // - Alert fires at 90%
  // - Alert clears only when drops below 81% (90% * 0.9)
  // - This prevents oscillation around the threshold boundary
  private readonly DEFAULT_ALERT_HYSTERESIS_FACTOR = DEFAULT_ALERT_CONFIG.hysteresisFactor;

  // Alert hysteresis state: one entry per alert type × connection × webhook
  // (plus one OTLP compliance key per connection). Evicting a still-"fired"
  // entry makes it re-fire on the next poll, so size generously; large fleets
  // can raise it with WEBHOOK_ALERT_STATE_MAX. The 24h TTL re-arms any
  // condition that persists longer than a day (intended reminder).
  private readonly ALERT_STATE_MAX = 10_000;
  private readonly ALERT_STATE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

  // Response body size limits (defaults, can be overridden per-webhook)
  // 10KB limit: Balances debug utility vs. database storage costs
  // Large HTML error pages (500 errors) often exceed this, but we capture enough for debugging
  // For full responses, consider object storage integration (S3, etc.)
  private readonly DEFAULT_MAX_STORED_RESPONSE_BODY_BYTES =
    DEFAULT_DELIVERY_CONFIG.maxResponseBodyBytes;

  // Test webhook response preview limit (1KB)
  // Smaller than delivery limit since test responses are returned synchronously to API caller
  private readonly MAX_TEST_RESPONSE_PREVIEW_BYTES = 1_000;

  // Track alert states with LRU cache to prevent memory leak
  private alertStates: LRUCache<string, AlertState>;
  private readonly pendingLookups = new Map<string, { count: number; generation: number }>();
  private readonly retryingDeliveries = new LRUCache<string, () => void>({
    max: this.ALERT_STATE_MAX,
    ttl: this.ALERT_STATE_CACHE_TTL_MS,
  });

  // Instance context
  private readonly sourceHost: string;
  private readonly sourcePort: number;
  private readonly appBaseUrl?: string;

  constructor(
    @Inject('STORAGE_CLIENT') private readonly storageClient: StoragePort,
    private readonly webhooksService: WebhooksService,
    private readonly configService: ConfigService,
    @Optional() private readonly connectionRegistry?: ConnectionRegistry,
  ) {
    this.DEFAULT_REQUEST_TIMEOUT_MS = this.configService.get<number>(
      'WEBHOOK_TIMEOUT_MS',
      DEFAULT_DELIVERY_CONFIG.timeoutMs,
    );
    this.alertStates = new LRUCache<string, AlertState>({
      max: this.resolveAlertStateMax(),
      ttl: this.ALERT_STATE_CACHE_TTL_MS,
    });
    this.sourceHost = this.configService.get<string>('database.host', 'localhost');
    this.sourcePort = this.configService.get<number>('database.port', 6379);
    this.appBaseUrl = this.configService.get<string>('FRONTEND_URL');
    // Build the allowlist at startup so the cloud-mode warning is logged then.
    webhookNetworkPolicy();
  }

  // ConfigService hands back the raw env string (no validation in ConfigModule),
  // and lru-cache throws on a non-integer max, so parse it here.
  private resolveAlertStateMax(): number {
    const raw = this.configService.get<string | number>('WEBHOOK_ALERT_STATE_MAX');
    if (raw === undefined || raw === null || raw === '') return this.ALERT_STATE_MAX;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 1) {
      this.logger.warn(
        `Invalid WEBHOOK_ALERT_STATE_MAX "${raw}", using default ${this.ALERT_STATE_MAX}`,
      );
      return this.ALERT_STATE_MAX;
    }
    return parsed;
  }

  /**
   * Get host/port for a connection, falling back to default config values
   */
  private getInstanceInfo(connectionId?: string): { host: string; port: number } {
    if (connectionId && this.connectionRegistry) {
      const config = this.connectionRegistry.getConfig(connectionId);
      if (config) {
        return { host: config.host, port: config.port };
      }
    }
    return { host: this.sourceHost, port: this.sourcePort };
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.storageRetryBuffer.length > 0) {
      this.logger.warn(
        `Discarding ${this.storageRetryBuffer.length} webhook event(s) buffered after storage failures on shutdown`,
      );
      this.storageRetryBuffer = [];
    }
  }

  getStorageRetryBufferStats(): { bufferedEvents: number; droppedEvents: number } {
    return {
      bufferedEvents: this.storageRetryBuffer.length,
      droppedEvents: this.droppedEventCount,
    };
  }

  /**
   * Dispatch a webhook event to all subscribed webhooks
   * @returns true when the event was accepted: every delivery succeeded, was
   * skipped, is owned by the retry processor (RETRYING), or is held in the
   * in-memory storage retry buffer because storage failed before its
   * delivery row was written. false only for terminal failures nothing else
   * will retry. Never throws for delivery failures.
   */
  async dispatchEvent(
    eventType: WebhookEventType,
    data: Record<string, unknown>,
    connectionId?: string,
    filter?: DispatchFilter,
  ): Promise<boolean> {
    const enrichedData = connectionId ? { ...data, connectionId } : data;
    const skip = filter?.skip;
    if (!skip) {
      return this.dispatchPendingEvent(
        this.createPendingEvent(eventType, enrichedData, connectionId, undefined, filter),
      );
    }
    let webhooks: Webhook[];
    try {
      webhooks = await this.webhooksService.getWebhooksByEvent(eventType, connectionId);
    } catch (error) {
      this.logger.error(`Failed to look up webhooks for event ${eventType}:`, error);
      return this.bufferEvent(
        this.createPendingEvent(eventType, enrichedData, connectionId, undefined, filter),
      );
    }
    const targets = webhooks.filter((webhook) => !skip(webhook));
    if (targets.length === 0) return true;
    return this.dispatchPendingEvent(
      this.createPendingEvent(
        eventType,
        enrichedData,
        connectionId,
        targets.map((webhook) => webhook.id),
        filter,
      ),
      targets,
    );
  }

  /**
   * Send an event to the webhooks scoped to any of these connections, each as that
   * connection's own event. Global webhooks are left to dispatchEvent. It costs one
   * webhook lookup however many connections there are, and if that lookup fails the
   * retry buffer holds one entry for the whole fan-out, so a large cluster cannot
   * push other events out of the buffer.
   * @returns the same as dispatchEvent
   */
  async dispatchScopedCopies(
    eventType: WebhookEventType,
    data: Record<string, unknown>,
    connectionIds: readonly string[],
  ): Promise<boolean> {
    if (connectionIds.length === 0) return true;
    const wanted = new Set(connectionIds);
    const fanOut = this.createPendingEvent(eventType, data);
    fanOut.expand = async () => {
      const scoped = await this.webhooksService.getScopedWebhooksByEvent(eventType);
      const byConnection = new Map<string, Webhook[]>();
      for (const webhook of scoped) {
        if (!webhook.connectionId || !wanted.has(webhook.connectionId)) continue;
        const held = byConnection.get(webhook.connectionId);
        if (held) held.push(webhook);
        else byConnection.set(webhook.connectionId, [webhook]);
      }
      return [...byConnection].map(([connectionId, webhooks]) => ({
        webhooks,
        event: {
          ...this.createPendingEvent(
            eventType,
            { ...data, connectionId },
            connectionId,
            webhooks.map((webhook) => webhook.id),
            // A retried copy is looked up again by connection, which also returns
            // global webhooks and any webhook moved off this connection since.
            { skip: (webhook) => webhook.connectionId !== connectionId },
          ),
          sequence: fanOut.sequence,
          timestamp: fanOut.timestamp,
        },
      }));
    };
    return this.dispatchPendingEvent(fanOut);
  }

  private createPendingEvent(
    eventType: WebhookEventType,
    data: Record<string, unknown>,
    connectionId?: string,
    targetWebhookIds?: string[],
    filter?: DispatchFilter,
  ): PendingEvent {
    return {
      sequence: this.nextEventSequence++,
      eventType,
      data,
      connectionId,
      timestamp: Date.now(),
      payloads: new Map(),
      pendingWebhookIds: targetWebhookIds ? new Set(targetWebhookIds) : null,
      unconfirmedWebhookIds: new Set(),
      skip: filter?.skip,
      onDelivered: filter?.onDelivered,
    };
  }

  private async dispatchPendingEvent(
    event: PendingEvent,
    webhooks?: Webhook[],
  ): Promise<boolean> {
    if (this.storageRetryBuffer.length > 0) {
      return this.bufferEvent(event);
    }

    const dispatch = this.deliverDirectly(event, webhooks);
    this.inFlightDirectDispatches.add(dispatch);
    try {
      return await dispatch;
    } finally {
      this.inFlightDirectDispatches.delete(dispatch);
    }
  }

  private async deliverDirectly(event: PendingEvent, webhooks?: Webhook[]): Promise<boolean> {
    const outcome = await this.deliverEvent(event, webhooks);
    if (outcome.storageUnavailable && !this.bufferEvent(event)) {
      return false;
    }
    return !outcome.terminalFailure;
  }

  private async deliverEvent(
    event: PendingEvent,
    knownWebhooks?: Webhook[],
  ): Promise<{ storageUnavailable: boolean; terminalFailure: boolean }> {
    const { eventType, connectionId } = event;
    if (event.expand) {
      return this.deliverExpanded(eventType, event.expand);
    }
    let webhooks: Webhook[];
    if (knownWebhooks) {
      webhooks = knownWebhooks;
    } else {
      try {
        webhooks = await this.webhooksService.getWebhooksByEvent(eventType, connectionId);
      } catch (error) {
        this.logger.error(`Failed to look up webhooks for event ${eventType}:`, error);
        return { storageUnavailable: true, terminalFailure: false };
      }
    }

    const pending = event.pendingWebhookIds;
    const targets = webhooks.filter(
      (webhook) => (!pending || pending.has(webhook.id)) && !event.skip?.(webhook),
    );
    event.pendingWebhookIds = new Set(targets.map((webhook) => webhook.id));

    if (targets.length === 0) {
      this.logger.debug(
        `No webhooks subscribed to event: ${eventType}${connectionId ? ` for connection ${connectionId}` : ''}`,
      );
      return { storageUnavailable: false, terminalFailure: false };
    }

    this.logger.log(
      `Dispatching ${eventType} to ${targets.length} webhook(s)${connectionId ? ` for connection ${connectionId}` : ''}`,
    );

    const settled = await Promise.allSettled(
      targets.map((webhook) => this.dispatchToWebhook(webhook, event)),
    );

    const storageUnavailable = settled.some(
      (result) => result.status === 'fulfilled' && result.value === STORAGE_UNAVAILABLE,
    );
    const failed = settled.filter((result) => {
      if (result.status === 'rejected') {
        return true;
      }
      return (
        result.value === DeliveryStatus.FAILED || result.value === DeliveryStatus.DEAD_LETTER
      );
    });

    if (failed.length > 0) {
      this.logger.warn(
        `Webhook dispatch for ${eventType} had ${failed.length}/${settled.length} failed deliveries`,
      );
    }

    return { storageUnavailable, terminalFailure: failed.length > 0 };
  }

  private async deliverExpanded(
    eventType: WebhookEventType,
    expand: () => Promise<ExpandedEvent[]>,
  ): Promise<{ storageUnavailable: boolean; terminalFailure: boolean }> {
    let copies: ExpandedEvent[];
    try {
      copies = await expand();
    } catch (error) {
      this.logger.error(`Failed to look up scoped webhooks for event ${eventType}:`, error);
      return { storageUnavailable: true, terminalFailure: false };
    }
    // From here each copy buffers itself if storage fails.
    const delivered = await Promise.all(
      copies.map(({ event, webhooks }) => this.deliverDirectly(event, webhooks)),
    );
    return { storageUnavailable: false, terminalFailure: delivered.includes(false) };
  }

  private bufferEvent(event: PendingEvent): boolean {
    if (this.destroyed) {
      this.logger.error(
        `Dropping ${event.eventType} event: storage unavailable and the dispatcher is shutting down`,
      );
      return false;
    }

    if (this.storageRetryBuffer.length >= this.STORAGE_RETRY_BUFFER_MAX_EVENTS) {
      const dropIndex = this.storageRetryBuffer[0] === this.inFlightEvent ? 1 : 0;
      const [dropped] = this.storageRetryBuffer.splice(dropIndex, 1);
      this.droppedEventCount++;
      this.logger.error(
        `Webhook storage retry buffer full (${this.STORAGE_RETRY_BUFFER_MAX_EVENTS} events); dropped ${dropped.eventType} event from ${new Date(dropped.timestamp).toISOString()} (${this.droppedEventCount} dropped since start)`,
      );
    }

    let insertAt = this.storageRetryBuffer.length;
    while (insertAt > 0 && this.storageRetryBuffer[insertAt - 1].sequence > event.sequence) {
      insertAt--;
    }
    this.storageRetryBuffer.splice(insertAt, 0, event);
    this.logger.warn(
      `Buffered ${event.eventType} event for retry after a storage failure (${this.storageRetryBuffer.length} buffered)`,
    );
    this.scheduleFlush();
    return true;
  }

  private scheduleFlush(): void {
    if (this.flushTimer || this.destroyed) {
      return;
    }
    const delay = Math.min(
      this.STORAGE_RETRY_INITIAL_DELAY_MS * Math.pow(2, this.consecutiveFlushFailures),
      this.STORAGE_RETRY_MAX_DELAY_MS,
    );
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flushStorageRetryBuffer();
    }, delay);
  }

  private async flushStorageRetryBuffer(): Promise<void> {
    if (this.flushing || this.destroyed) {
      return;
    }
    this.flushing = true;
    try {
      await Promise.allSettled([...this.inFlightDirectDispatches]);
      await this.drainStorageRetryBuffer();
    } finally {
      this.flushing = false;
    }
  }

  private async drainStorageRetryBuffer(): Promise<void> {
    let flushed = 0;
    while (this.storageRetryBuffer.length > 0 && !this.destroyed) {
      const event = this.storageRetryBuffer[0];
      this.inFlightEvent = event;
      let storageUnavailable: boolean;
      try {
        storageUnavailable = (await this.deliverEvent(event)).storageUnavailable;
      } finally {
        this.inFlightEvent = null;
      }

      if (storageUnavailable) {
        this.consecutiveFlushFailures++;
        this.scheduleFlush();
        return;
      }

      const index = this.storageRetryBuffer.indexOf(event);
      if (index !== -1) {
        this.storageRetryBuffer.splice(index, 1);
      }
      flushed++;
    }

    this.consecutiveFlushFailures = 0;
    if (flushed > 0) {
      this.logger.log(`Storage recovered; dispatched ${flushed} buffered webhook event(s)`);
    }
  }

  /**
   * Check if alert should fire (with hysteresis to prevent flapping)
   */
  shouldFireAlert(
    alertKey: string,
    currentValue: number,
    threshold: number,
    isAbove: boolean,
    hysteresisFactor: number = this.DEFAULT_ALERT_HYSTERESIS_FACTOR,
  ): boolean {
    const state = this.alertStates.get(alertKey);
    const conditionMet = isAbove ? currentValue >= threshold : currentValue <= threshold;

    if (!state) {
      // No previous state - fire if condition is met
      if (conditionMet) {
        this.alertStates.set(alertKey, {
          fired: true,
          firedAt: Date.now(),
          value: currentValue,
        });
        return true;
      }
      return false;
    }

    // Already fired - check for recovery (configurable hysteresis)
    const recoveryThreshold = isAbove
      ? threshold * hysteresisFactor
      : threshold * (2 - hysteresisFactor); // Mirror for below-threshold alerts
    const recovered = isAbove ? currentValue < recoveryThreshold : currentValue > recoveryThreshold;

    if (recovered) {
      this.alertStates.delete(alertKey);
      this.logger.debug(`Alert ${alertKey} recovered: ${currentValue} (threshold: ${threshold})`);
    }

    return false;
  }

  isThresholdAlertActive(alertKeyPrefix: string, connectionId: string, webhookId: string): boolean {
    return this.alertStates.has(`${alertKeyPrefix}:${connectionId}:${webhookId}`);
  }

  clearThresholdAlertPerWebhook(alertKeyPrefix: string, connectionId: string): void {
    const generationKey = `${alertKeyPrefix}:${connectionId}`;
    const pending = this.pendingLookups.get(generationKey);
    if (pending) pending.generation += 1;
    const connectionPrefix = `${generationKey}:`;
    const keys = [...this.alertStates.keys()].filter((key) => key.startsWith(connectionPrefix));
    for (const key of keys) {
      this.alertStates.delete(key);
    }
  }

  /**
   * Dispatch threshold-based alert (e.g., memory.critical, connection.critical)
   * Uses global threshold - consider using dispatchThresholdAlertPerWebhook for per-webhook thresholds
   * Returns whether the alert edge actually fired (hysteresis suppresses repeats).
   */
  async dispatchThresholdAlert(
    eventType: WebhookEventType,
    alertKey: string,
    currentValue: number,
    threshold: number,
    isAbove: boolean,
    data: Record<string, unknown>,
    connectionId?: string,
  ): Promise<boolean> {
    if (!this.shouldFireAlert(alertKey, currentValue, threshold, isAbove)) {
      return false;
    }

    this.logger.log(
      `Threshold alert triggered: ${eventType} (${currentValue} ${isAbove ? '>=' : '<='} ${threshold})`,
    );
    await this.dispatchEvent(eventType, data, connectionId);
    return true;
  }

  /**
   * Dispatch threshold-based alert with per-webhook threshold configuration
   * Each webhook can have its own threshold for the same alert type
   * @param eventType The event type to dispatch
   * @param alertKeyPrefix Prefix for alert state tracking
   * @param currentValue The current metric value
   * @param thresholdKey The threshold key to use
   * @param isAbove True if alert fires when value is above threshold
   * @param data Event data payload
   * @param connectionId Optional connection ID to filter webhooks and include in payload
   */
  private trackLookup(alertKeyPrefix: string, connectionId?: string): () => boolean {
    if (!connectionId) return () => true;
    const key = `${alertKeyPrefix}:${connectionId}`;
    const pending = this.pendingLookups.get(key) ?? { count: 0, generation: 0 };
    pending.count += 1;
    this.pendingLookups.set(key, pending);
    const generation = pending.generation;
    let settled = false;
    return () => {
      if (!settled) {
        settled = true;
        pending.count -= 1;
        if (pending.count === 0) this.pendingLookups.delete(key);
      }
      return pending.generation === generation;
    };
  }

  async dispatchThresholdAlertPerWebhook(
    eventType: WebhookEventType,
    alertKeyPrefix: string,
    currentValue: number,
    thresholdKey: keyof WebhookThresholds,
    isAbove: boolean,
    data: Record<string, unknown> | ((threshold: number) => Record<string, unknown>),
    connectionId?: string,
    filter?: DispatchFilter,
  ): Promise<boolean> {
    let firedAny = false;
    const settleLookup = this.trackLookup(alertKeyPrefix, connectionId);
    try {
      // Get webhooks subscribed to this event, filtered by connectionId
      const webhooks = await this.webhooksService.getWebhooksByEvent(eventType, connectionId);
      if (!settleLookup()) {
        return false;
      }

      if (webhooks.length === 0) {
        this.logger.debug(
          `No webhooks subscribed to event: ${eventType}${connectionId ? ` for connection ${connectionId}` : ''}`,
        );
        return false;
      }

      // Dispatch to each webhook with its own threshold
      await Promise.allSettled(
        webhooks.map(async (webhook) => {
          // Get per-webhook threshold and alert config
          const threshold = getThreshold(webhook, thresholdKey);
          const alertConfig = getAlertConfig(webhook);

          // Use per-webhook alert key to track state independently
          // Include connectionId in alert key for per-connection tracking
          const alertKey = connectionId
            ? `${alertKeyPrefix}:${connectionId}:${webhook.id}`
            : `${alertKeyPrefix}:${webhook.id}`;

          if (
            this.shouldFireAlert(
              alertKey,
              currentValue,
              threshold,
              isAbove,
              alertConfig.hysteresisFactor,
            )
          ) {
            if (filter?.skip?.(webhook)) {
              this.logger.debug(
                `Threshold alert ${eventType} for webhook ${webhook.id} skipped: already alerted`,
              );
              return;
            }
            this.logger.log(
              `Threshold alert triggered for webhook ${webhook.id}: ${eventType} (${currentValue} ${isAbove ? '>=' : '<='} ${threshold})`,
            );

            firedAny = true;
            // Add threshold info to data
            const base = typeof data === 'function' ? data(threshold) : data;
            const enrichedData = {
              ...base,
              threshold,
              thresholdKey,
              ...(connectionId && { connectionId }),
            };

            const firedState = this.alertStates.peek(alertKey);
            const onDelivered = filter?.onDelivered;
            await this.dispatchPendingEvent(
              this.createPendingEvent(eventType, enrichedData, connectionId, [webhook.id], {
                skip: filter?.skip,
                onDelivered:
                  onDelivered &&
                  ((webhookId) => {
                    if (this.alertStates.peek(alertKey) === firedState) onDelivered(webhookId);
                  }),
              }),
              [webhook],
            );
          }
        }),
      );
    } catch (error) {
      this.logger.error(`Failed to dispatch per-webhook threshold alert ${eventType}:`, error);
    } finally {
      settleLookup();
    }
    return firedAny;
  }

  /**
   * Dispatch health change events (instance.down, instance.up)
   * @param eventType The health event type
   * @param data Event data payload
   * @param connectionId Optional connection ID to include in payload
   */
  async dispatchHealthChange(
    eventType: WebhookEventType.INSTANCE_DOWN | WebhookEventType.INSTANCE_UP,
    data: Record<string, unknown>,
    connectionId?: string,
  ): Promise<void> {
    await this.dispatchEvent(eventType, data, connectionId);
  }

  /**
   * Sanitize custom headers to prevent header injection
   */
  private sanitizeHeaders(headers: Record<string, string>): Record<string, string> {
    const sanitized: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers || {})) {
      const lowerKey = key.toLowerCase();
      if (!this.BLOCKED_HEADERS.includes(lowerKey)) {
        sanitized[key] = value;
      } else {
        this.logger.warn(`Blocked restricted header in webhook: ${key}`);
      }
    }
    return sanitized;
  }

  /**
   * Generate signature with timestamp for replay attack protection
   */
  generateSignatureWithTimestamp(payload: string, secret: string, timestamp: number): string {
    const signedContent = `${timestamp}.${payload}`;
    return this.webhooksService.generateSignature(signedContent, secret);
  }

  /**
   * Dispatch event to a single webhook
   * @returns The delivery status, null when skipped (disabled or already
   * handled), or STORAGE_UNAVAILABLE when the delivery row could not be written.
   */
  private async dispatchToWebhook(
    webhook: Webhook,
    event: PendingEvent,
  ): Promise<DeliveryStatus | null | typeof STORAGE_UNAVAILABLE> {
    // Skip if webhook is disabled
    if (!webhook.enabled) {
      this.logger.debug(`Skipping disabled webhook: ${webhook.id}`);
      event.pendingWebhookIds?.delete(webhook.id);
      return null;
    }

    const payload = this.getOrCreatePayload(webhook.id, event);

    let deliveryId: string | null;
    try {
      deliveryId = await this.persistDelivery(webhook.id, event, payload);
    } catch (error) {
      event.unconfirmedWebhookIds.add(webhook.id);
      this.logger.error(
        `Failed to create delivery for webhook ${webhook.id} (${event.eventType}):`,
        error,
      );
      return STORAGE_UNAVAILABLE;
    }

    event.pendingWebhookIds?.delete(webhook.id);
    if (deliveryId === null) {
      return null;
    }
    const status = await this.sendWebhook(webhook, deliveryId, payload, false);
    const onDelivered = event.onDelivered;
    if (status === DeliveryStatus.SUCCESS) onDelivered?.(webhook.id);
    if (status === DeliveryStatus.RETRYING && onDelivered) {
      this.retryingDeliveries.set(deliveryId, () => onDelivered(webhook.id));
    }
    return status;
  }

  private getOrCreatePayload(webhookId: string, event: PendingEvent): WebhookPayload {
    const existing = event.payloads.get(webhookId);
    if (existing) {
      return existing;
    }
    const instanceInfo = this.getInstanceInfo(event.connectionId);
    const payload: WebhookPayload = {
      id: crypto.randomUUID(),
      event: event.eventType,
      timestamp: event.timestamp,
      instance: {
        host: instanceInfo.host,
        port: instanceInfo.port,
        connectionId: event.connectionId,
      },
      data: event.data,
    };
    event.payloads.set(webhookId, payload);
    return payload;
  }

  private async persistDelivery(
    webhookId: string,
    event: PendingEvent,
    payload: WebhookPayload,
  ): Promise<string | null> {
    if (event.unconfirmedWebhookIds.has(webhookId)) {
      const recent = await this.storageClient.getDeliveriesByWebhook(
        webhookId,
        this.UNCONFIRMED_DELIVERY_LOOKBACK,
      );
      const written = recent.find((delivery) => delivery.payload?.id === payload.id);
      if (written) {
        event.unconfirmedWebhookIds.delete(webhookId);
        return written.status === DeliveryStatus.PENDING && written.attempts === 0
          ? written.id
          : null;
      }
    }

    // Create delivery record with connectionId for scoping
    const delivery = await this.storageClient.createDelivery({
      webhookId,
      eventType: event.eventType,
      payload,
      status: DeliveryStatus.PENDING,
      attempts: 0,
      connectionId: event.connectionId,
    });
    event.unconfirmedWebhookIds.delete(webhookId);
    return delivery.id;
  }

  // Guarded in production, and in every environment once a private-network
  // allowlist is set, so delivery enforces what create and update accepted.
  private async post(url: string, headers: Record<string, string>, body: string, signal: AbortSignal): Promise<Response> {
    const privateNetworkPolicy = webhookNetworkPolicy();
    if (!privateNetworkPolicy && process.env.NODE_ENV !== 'production') {
      return pinnedRequest(url, { method: 'POST', headers, body, signal });
    }
    const guard = { label: 'webhook URL', privateNetworkPolicy };
    assertConnectableIpLiteral(url, guard);
    return pinnedRequest(url, { method: 'POST', headers, body, signal, lookup: guardedLookup(guard) });
  }

  /**
   * Headers for one outbound webhook request: JSON content type, user agent,
   * HMAC signature over `body` at `timestamp`, `extra` per-call headers, then
   * the webhook's sanitized custom headers. Throws before anything is sent if
   * a custom header is rejected (callers rely on that to know the request
   * never left).
   */
  private buildRequestHeaders(
    webhook: Webhook,
    body: string,
    timestamp: number,
    extra: Record<string, string>,
  ): Record<string, string> {
    const signature = this.generateSignatureWithTimestamp(body, webhook.secret || '', timestamp);
    const sanitizedCustomHeaders = this.sanitizeHeaders(webhook.headers || {});
    return {
      'Content-Type': 'application/json',
      'User-Agent': 'BetterDB-Monitor/1.0',
      'X-Webhook-Signature': signature,
      'X-Webhook-Timestamp': timestamp.toString(),
      ...extra,
      ...sanitizedCustomHeaders,
    };
  }

  /**
   * POST `body` to `url` with a timeout. Resolves with the Response for any
   * HTTP status; rejects on timeout (`AbortError`), blocked address, DNS or
   * connection errors. The timer is always cleared.
   *
   * With `read`, the timer stays armed until `read` has consumed the response
   * body, so a receiver that sends headers and then stalls also times out
   * (`AbortError`). Aborting the signal does not reliably surface as an
   * AbortError from a body read (callers swallow read errors), so the read is
   * raced against the abort.
   */
  private async postWithTimeout<T = Response>(
    url: string,
    headers: Record<string, string>,
    body: string,
    timeoutMs: number,
    read?: (response: Response) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.post(url, headers, body, controller.signal);
      if (!read) return response as T;
      let onAbort: (() => void) | undefined;
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
        controller.signal.addEventListener('abort', onAbort, { once: true });
      });
      try {
        return await Promise.race([read(response), aborted]);
      } finally {
        if (onAbort) controller.signal.removeEventListener('abort', onAbort);
      }
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Run PagerDuty sends for one webhook + incident one at a time, in arrival
   * order. A trigger retry and its resolve that are due in the same poll can
   * otherwise race; serialized, the trigger's supersede check always sees a
   * resolve that was queued before it, and a resolve queued after a trigger
   * closes what that trigger opened.
   */
  private serializePagerDuty<T>(webhook: Webhook, payload: WebhookPayload, task: () => Promise<T>): Promise<T> {
    if (webhook.payloadFormat !== WebhookPayloadFormat.PAGERDUTY) return task();
    const key = `${webhook.id}|${incidentDedupKey(payload)}`;
    const previous = this.pagerDutyChains.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(task);
    const tail = run.catch(() => undefined);
    this.pagerDutyChains.set(key, tail);
    void tail.then(() => {
      if (this.pagerDutyChains.get(key) === tail) this.pagerDutyChains.delete(key);
    });
    return run;
  }

  /**
   * Send webhook HTTP request
   * @param retry Whether this is a retry of a stored delivery, when the caller
   * knows it (first sends and the retry processor do); when omitted it is read
   * from storage.
   * @returns The status for this attempt (SUCCESS only on 2xx).
   */
  sendWebhook(
    webhook: Webhook,
    deliveryId: string,
    payload: WebhookPayload,
    retry?: boolean,
  ): Promise<DeliveryStatus> {
    return this.serializePagerDuty(webhook, payload, () =>
      this.sendWebhookNow(webhook, deliveryId, payload, retry),
    );
  }

  private async sendWebhookNow(
    webhook: Webhook,
    deliveryId: string,
    payload: WebhookPayload,
    retry?: boolean,
  ): Promise<DeliveryStatus> {
    const startTime = Date.now();
    let status: DeliveryStatus;
    let statusCode: number | undefined;
    let responseBody: string | undefined;
    let retryAfterMs: number | undefined;

    // Get per-webhook delivery config
    const deliveryConfig = getDeliveryConfig(webhook);
    const timeoutMs = deliveryConfig.timeoutMs;
    const maxResponseBodyBytes = deliveryConfig.maxResponseBodyBytes;

    if (await this.isSupersededPagerDutyRetry(webhook, deliveryId, payload, retry)) {
      const dedupKey = incidentDedupKey(payload);
      const wasTrigger = incidentAction(payload.event) === 'trigger';
      this.logger.log(
        `PagerDuty retry for ${webhook.id} skipped: ${dedupKey} was ${wasTrigger ? 'resolved after this trigger' : 'triggered again after this resolve'}`,
      );
      await this.updateDelivery(deliveryId, webhook, DeliveryStatus.SUCCESS, {
        responseBody: wasTrigger
          ? 'Not sent: incident already resolved by a later recovery event'
          : 'Not sent: incident triggered again after this recovery event',
        durationMs: Date.now() - startTime,
      });
      return DeliveryStatus.SUCCESS;
    }

    try {
      // Prepare request (body rendered per webhook.payloadFormat; PagerDuty
      // change events go to the Change Events endpoint of the same region)
      const rendered = renderWebhookRequest(webhook, payload, this.appBaseUrl);
      const payloadString = rendered.body;

      const headers = this.buildRequestHeaders(webhook, payloadString, payload.timestamp, {
        'X-Webhook-Id': webhook.id,
        'X-Webhook-Delivery-Id': deliveryId,
        'X-Webhook-Event': payload.event,
      });

      // Send request with timeout
      try {
        const { response, text } = await this.postWithTimeout(
          rendered.url,
          headers,
          payloadString,
          timeoutMs,
          async (res) => ({ response: res, text: await res.text().catch(() => '') }),
        );

        statusCode = response.status;
        responseBody = text;

        // Consider 2xx as success
        if (response.ok) {
          status = DeliveryStatus.SUCCESS;
          this.blockedWebhookIds.delete(webhook.id);
          this.logger.log(`Webhook delivered successfully: ${webhook.id} -> ${webhook.url}`);
          this.recordPagerDutyDelivery(webhook, payload);
        } else if (statusCode >= 300 && statusCode < 400) {
          status = DeliveryStatus.FAILED;
          this.logger.warn(
            `Webhook delivery redirect not followed (HTTP ${statusCode}): ${webhook.id} -> ${webhook.url}`,
          );
        } else if (statusCode === 429) {
          // Rate limited (PagerDuty, Slack, Discord, Teams all answer 429 under
          // burst): the event is valid, so retry with backoff instead of
          // dropping it like other 4xx responses.
          status = DeliveryStatus.RETRYING;
          retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
          this.logger.warn(`Webhook delivery rate limited (HTTP 429): ${webhook.id} -> ${webhook.url}`);
        } else if (statusCode >= 400 && statusCode < 500) {
          // 4xx errors are client errors - don't retry
          status = DeliveryStatus.FAILED;
          this.logger.warn(
            `Webhook delivery failed with client error ${statusCode}: ${webhook.id} -> ${webhook.url}`,
          );
        } else {
          // 5xx errors are server errors - retry
          status = DeliveryStatus.RETRYING;
          this.logger.warn(
            `Webhook delivery failed with server error ${statusCode}: ${webhook.id} -> ${webhook.url}`,
          );
        }
      } catch (fetchError) {
        // Handle specific errors
        if (fetchError instanceof BlockedAddressError) {
          status = DeliveryStatus.FAILED;
          responseBody = fetchError.message;
          // Every delivery is recorded as failed; warn once per webhook, not once per delivery.
          if (!this.blockedWebhookIds.has(webhook.id)) {
            this.blockedWebhookIds.add(webhook.id);
            this.logger.warn(`Webhook delivery blocked: ${webhook.id} -> ${webhook.url}`);
          }
        } else if (fetchError instanceof Error && fetchError.name === 'AbortError') {
          status = DeliveryStatus.RETRYING;
          responseBody = 'Request timeout';
          this.logger.warn(`Webhook delivery timeout: ${webhook.id} -> ${webhook.url}`);
        } else {
          status = DeliveryStatus.RETRYING;
          responseBody =
            fetchError instanceof Error && fetchError.message
              ? fetchError.message
              : 'Network error';
          this.logger.error(`Webhook delivery error: ${webhook.id} -> ${webhook.url}`, fetchError);
        }
      }
    } catch (error) {
      status = DeliveryStatus.FAILED;
      responseBody = error instanceof Error && error.message ? error.message : 'Unknown error';
      this.logger.error(`Failed to send webhook ${webhook.id}:`, error);
    }

    const durationMs = Date.now() - startTime;

    // Update delivery record; a 429 past the rate-limit window comes back FAILED
    status = await this.updateDelivery(deliveryId, webhook, status, {
      statusCode,
      responseBody: responseBody?.substring(0, maxResponseBodyBytes),
      durationMs,
      retryAfterMs,
    });

    if (status !== DeliveryStatus.RETRYING) {
      const onDelivered = this.retryingDeliveries.get(deliveryId);
      this.retryingDeliveries.delete(deliveryId);
      if (status === DeliveryStatus.SUCCESS) onDelivered?.();
    }
    return status;
  }

  /** Remember the latest delivered trigger and resolve of each incident that can be resolved. */
  private recordPagerDutyDelivery(webhook: Webhook, payload: WebhookPayload): void {
    if (webhook.payloadFormat !== WebhookPayloadFormat.PAGERDUTY || !this.isPairedPagerDutyEvent(payload)) {
      return;
    }
    const key = `${webhook.id}|${incidentAction(payload.event)}|${incidentDedupKey(payload)}`;
    const previous = this.pagerDutyDeliveredAt.get(key) ?? 0;
    this.pagerDutyDeliveredAt.delete(key);
    this.pagerDutyDeliveredAt.set(key, Math.max(previous, payload.timestamp));
    if (this.pagerDutyDeliveredAt.size > this.PAGERDUTY_DELIVERED_MAX_ENTRIES) {
      const oldest = this.pagerDutyDeliveredAt.keys().next();
      if (!oldest.done) this.pagerDutyDeliveredAt.delete(oldest.value);
    }
  }

  /** Whether the event opens or closes an incident that has both an opener and a resolver. */
  private isPairedPagerDutyEvent(payload: WebhookPayload): boolean {
    return incidentAction(payload.event) === 'resolve' || PAGERDUTY_OPENERS_WITH_RESOLVER.has(payload.event);
  }

  /**
   * True when `payload` is a PagerDuty retry that a newer event for the same
   * incident has overtaken: a trigger whose condition has since recovered
   * (sending it would reopen the incident), or a resolve whose condition has
   * since come back (sending it would close a live incident). First sends are
   * never checked; every retry is, including one that follows only 429s (those
   * leave `attempts` at 0). Never throws.
   */
  private async isSupersededPagerDutyRetry(
    webhook: Webhook,
    deliveryId: string,
    payload: WebhookPayload,
    retry?: boolean,
  ): Promise<boolean> {
    if (webhook.payloadFormat !== WebhookPayloadFormat.PAGERDUTY || !this.isPairedPagerDutyEvent(payload)) {
      return false;
    }
    try {
      if (retry === undefined) {
        const delivery = await this.storageClient.getDelivery(deliveryId);
        if (!delivery) return false;
        retry = delivery.attempts > 0 || delivery.status === DeliveryStatus.RETRYING;
      }
      if (!retry) return false;
      const dedupKey = incidentDedupKey(payload);
      // On equal timestamps the resolve wins, so an incident is never left open.
      return incidentAction(payload.event) === 'trigger'
        ? await this.deliveredSince(webhook, 'resolve', dedupKey, payload.timestamp)
        : await this.deliveredSince(webhook, 'trigger', dedupKey, payload.timestamp + 1);
    } catch (error) {
      this.logger.warn(
        `PagerDuty supersede check failed for ${webhook.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  /**
   * Whether a trigger or resolve (`action`) for this webhook and dedup key,
   * raised at or after `since`, was delivered. The in-memory map is empty after
   * a restart, so it falls back to the stored deliveries, newest first, until
   * one is older than `since` or SCAN_MAX rows are read.
   */
  private async deliveredSince(
    webhook: Webhook,
    action: 'trigger' | 'resolve',
    dedupKey: string,
    since: number,
  ): Promise<boolean> {
    const seen = this.pagerDutyDeliveredAt.get(`${webhook.id}|${action}|${dedupKey}`);
    if (seen !== undefined && seen >= since) return true;
    try {
      const pageSize = this.PAGERDUTY_DELIVERED_SCAN_PAGE;
      for (let offset = 0; offset < this.PAGERDUTY_DELIVERED_SCAN_MAX; offset += pageSize) {
        const page = await this.storageClient.getDeliveriesByWebhook(webhook.id, pageSize, offset);
        const found = page.some(
          (row) =>
            row.status === DeliveryStatus.SUCCESS &&
            row.payload !== undefined &&
            incidentAction(row.payload.event) === action &&
            incidentDedupKey(row.payload) === dedupKey &&
            row.payload.timestamp >= since,
        );
        if (found) return true;
        const oldest = page[page.length - 1]?.payload?.timestamp;
        if (page.length < pageSize || (oldest !== undefined && oldest < since)) return false;
      }
      return false;
    } catch {
      return false;
    }
  }

  /**
   * Update delivery record after attempt
   * @returns The status to report for this attempt: `status`, except a 429
   * past the rate-limit window, which is stored (and returned) as FAILED.
   */
  private async updateDelivery(
    deliveryId: string,
    webhook: Webhook,
    status: DeliveryStatus,
    details: {
      statusCode?: number;
      responseBody?: string;
      durationMs: number;
      retryAfterMs?: number;
    },
  ): Promise<DeliveryStatus> {
    try {
      const delivery = await this.storageClient.getDelivery(deliveryId);
      if (!delivery) {
        this.logger.error(`Delivery not found: ${deliveryId}`);
        return status;
      }

      // A 429 is the receiver asking us to slow down, not a failed attempt: it
      // does not count toward maxRetries (RATE_LIMIT_MAX_WINDOW_MS bounds it).
      const rateLimited = status === DeliveryStatus.RETRYING && details.statusCode === 429;
      const attempts = delivery.attempts + 1;
      const updates: Partial<Omit<WebhookDelivery, 'id' | 'webhookId' | 'createdAt'>> = {
        attempts: rateLimited ? delivery.attempts : attempts,
        status,
        statusCode: details.statusCode,
        responseBody: details.responseBody,
        durationMs: details.durationMs,
      };

      // If successful, mark as completed
      if (status === DeliveryStatus.SUCCESS) {
        updates.completedAt = Date.now();
      }

      // If retrying, calculate next retry time
      if (rateLimited && Date.now() - delivery.createdAt > RATE_LIMIT_MAX_WINDOW_MS) {
        status = DeliveryStatus.FAILED;
        updates.status = status;
        updates.responseBody = 'Rate limited (HTTP 429) for over 1 h; giving up';
        updates.completedAt = Date.now();
        this.logger.warn(`Delivery ${deliveryId} failed: rate limited for over 1 h`);
      } else if (
        status === DeliveryStatus.RETRYING &&
        (rateLimited || attempts < webhook.retryPolicy.maxRetries)
      ) {
        // 429s leave `attempts` alone, so their backoff grows with the time
        // already spent rate limited instead: each wait is as long as all the
        // waits before it (doubling), from initialDelayMs up to
        // RATE_LIMIT_MAX_DELAY_MS.
        const backoffMs = rateLimited
          ? Math.min(
              Math.max(webhook.retryPolicy.initialDelayMs, Date.now() - (delivery.createdAt || Date.now())),
              RATE_LIMIT_MAX_DELAY_MS,
            )
          : Math.min(
              webhook.retryPolicy.initialDelayMs *
                Math.pow(webhook.retryPolicy.backoffMultiplier, attempts - 1),
              webhook.retryPolicy.maxDelayMs,
            );
        updates.nextRetryAt = Date.now() + Math.max(backoffMs, details.retryAfterMs ?? 0);
      } else if (status === DeliveryStatus.RETRYING) {
        // Max retries reached - mark as dead letter for manual investigation
        updates.status = DeliveryStatus.DEAD_LETTER;
        updates.completedAt = Date.now();
        this.logger.warn(
          `Delivery ${deliveryId} moved to dead letter queue after ${attempts} attempts`,
        );
      }

      await this.storageClient.updateDelivery(deliveryId, updates);
    } catch (error) {
      this.logger.error(`Failed to update delivery ${deliveryId}:`, error);
    }
    return status;
  }

  /**
   * Close the incident a PagerDuty test opened. Best effort: a failure leaves
   * one low-urgency test incident behind, which the result reports.
   */
  private async resolvePagerDutyTest(
    webhook: Webhook,
    testPayload: WebhookPayload,
    timeoutMs: number,
  ): Promise<boolean> {
    const body = JSON.stringify(
      pagerDutyTestEvent(webhook.routingKey ?? '', webhook.id, 'resolve', testPayload),
    );
    try {
      // Same headers as the trigger, signed for this body.
      const headers = this.buildRequestHeaders(webhook, body, testPayload.timestamp, this.testHeaders(webhook, testPayload));
      return await this.postWithTimeout(webhook.url, headers, body, timeoutMs, async (response) => {
        await response.text().catch(() => '');
        return response.ok;
      });
    } catch (error) {
      this.logger.warn(
        `Failed to resolve PagerDuty test incident for webhook ${webhook.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  /** Per-call headers shared by the test trigger and its resolve. */
  private testHeaders(webhook: Webhook, testPayload: WebhookPayload): Record<string, string> {
    return {
      'X-Webhook-Id': webhook.id,
      'X-Webhook-Event': testPayload.event,
      'X-Webhook-Test': 'true',
    };
  }

  /**
   * Resolve the PagerDuty test incident only when the trigger may have been
   * accepted: it was sent and not rejected with a 4xx (429 included). A resolve
   * on a key with no open incident is a no-op, so resolving after a lost
   * response is harmless.
   */
  private shouldResolvePagerDutyTest(triggerSent: boolean, triggerStatus: number | undefined): boolean {
    if (!triggerSent) return false;
    if (triggerStatus === undefined) return true; // timeout / network error after send
    if (triggerStatus >= 400 && triggerStatus < 500) return false; // includes 429: not accepted
    return true; // 2xx, 3xx, 5xx
  }

  /**
   * Test a webhook by sending a test event
   */
  async testWebhook(webhook: Webhook): Promise<{
    success: boolean;
    statusCode?: number;
    responseBody?: string;
    error?: string;
    durationMs: number;
    payloadFormat?: WebhookPayloadFormat;
    renderedPayload?: Record<string, unknown>;
    testIncidentResolved?: boolean;
  }> {
    const startTime = Date.now();

    // Get per-webhook delivery config
    const deliveryConfig = getDeliveryConfig(webhook);
    const timeoutMs = deliveryConfig.timeoutMs;

    let renderedPayload: Record<string, unknown> | undefined;
    let testPayload: WebhookPayload | undefined;
    let triggerSent = false;
    let triggerStatus: number | undefined;
    let testIncidentResolved: boolean | undefined;
    const isPagerDuty = webhook.payloadFormat === WebhookPayloadFormat.PAGERDUTY;

    try {
      // Use first subscribed event for testing, or instance.down as fallback
      const testEventType =
        webhook.events.length > 0 ? webhook.events[0] : ('instance.down' as WebhookEventType);

      // Get instance info for the webhook's connection (consistent with real dispatches)
      const instanceInfo = this.getInstanceInfo(webhook.connectionId);

      testPayload = {
        id: crypto.randomUUID(),
        event: testEventType,
        timestamp: Date.now(),
        instance: {
          host: instanceInfo.host,
          port: instanceInfo.port,
          connectionId: webhook.connectionId,
        },
        data: {
          test: true,
          message: 'This is a test webhook from BetterDB Monitor',
        },
      };

      // A PagerDuty test must not page on, or resolve, a real incident: send
      // an info trigger on a per-webhook test key and resolve it afterwards.
      const payloadString = isPagerDuty
        ? JSON.stringify(pagerDutyTestEvent(webhook.routingKey ?? '', webhook.id, 'trigger', testPayload))
        : formatWebhookBody(webhook, testPayload, this.appBaseUrl);
      renderedPayload = JSON.parse(payloadString) as Record<string, unknown>;
      // The outbound body keeps the full key; only the returned preview is masked.
      if (isPagerDuty && typeof renderedPayload['routing_key'] === 'string' && renderedPayload['routing_key'] !== '') {
        renderedPayload = { ...renderedPayload, routing_key: redactRoutingKey(renderedPayload['routing_key']) };
      }
      // Throws before the post if a custom header is rejected, so triggerSent stays false.
      const headers = this.buildRequestHeaders(
        webhook,
        payloadString,
        testPayload.timestamp,
        this.testHeaders(webhook, testPayload),
      );

      let response: Response;
      let responseBody: string;
      try {
        ({ response, text: responseBody } = await this.postWithTimeout(
          webhook.url,
          headers,
          payloadString,
          timeoutMs,
          async (res) => {
            // `read` runs only once `post` has returned, so the request was sent.
            triggerSent = true;
            triggerStatus = res.status;
            return { response: res, text: await res.text().catch(() => '') };
          },
        ));
      } catch (error) {
        // A timeout means the request went out and only the response was lost.
        if (error instanceof Error && error.name === 'AbortError') triggerSent = true;
        throw error;
      }

      if (isPagerDuty && this.shouldResolvePagerDutyTest(triggerSent, triggerStatus)) {
        testIncidentResolved = await this.resolvePagerDutyTest(webhook, testPayload, timeoutMs);
      }
      const durationMs = Date.now() - startTime;

      return {
        success: response.ok,
        statusCode: response.status,
        responseBody: responseBody.substring(0, this.MAX_TEST_RESPONSE_PREVIEW_BYTES),
        durationMs,
        payloadFormat: webhook.payloadFormat ?? WebhookPayloadFormat.GENERIC,
        renderedPayload,
        ...(testIncidentResolved === undefined ? {} : { testIncidentResolved }),
      };
    } catch (error) {
      if (isPagerDuty && testPayload && this.shouldResolvePagerDutyTest(triggerSent, triggerStatus)) {
        testIncidentResolved = await this.resolvePagerDutyTest(webhook, testPayload, timeoutMs);
      }
      const durationMs = Date.now() - startTime;
      return {
        success: false,
        error: error instanceof Error && error.message ? error.message : 'Unknown error',
        durationMs,
        payloadFormat: webhook.payloadFormat ?? WebhookPayloadFormat.GENERIC,
        renderedPayload,
        ...(testIncidentResolved === undefined ? {} : { testIncidentResolved }),
      };
    }
  }
}
