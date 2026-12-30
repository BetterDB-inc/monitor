import { Injectable, Inject, Logger, BadRequestException, NotFoundException, ForbiddenException, Optional } from '@nestjs/common';
import { randomBytes, createHmac } from 'crypto';
import type { Webhook, WebhookDelivery, WebhookEventType, DEFAULT_RETRY_POLICY } from '@betterdb/shared';
import { Tier, validateEventsForTier, getRequiredTierForEvent, getEventsForTier, getLockedEventsForTier } from '@betterdb/shared';
import { WebhookPayloadFormat, hasPagerDutyEventsHost, isValidPagerDutyRoutingKey } from '@betterdb/shared';
import { assertSafeOutboundUrl } from '../common/utils/outbound-url-guard';
import { webhookNetworkPolicy, webhookPrivateHint } from './webhook-network-policy';
import { StoragePort } from '../common/interfaces/storage-port.interface';
import { CreateWebhookDto, UpdateWebhookDto } from '../common/dto/webhook.dto';
import { ConnectionRegistry } from '../connections/connection-registry.service';
import { redactRoutingKey } from './webhook-incident';
import { LicenseService } from '@proprietary/licenses';

@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);

  constructor(
    @Inject('STORAGE_CLIENT') private readonly storageClient: StoragePort,
    private readonly connectionRegistry: ConnectionRegistry,
    @Optional() private readonly licenseService?: LicenseService,
  ) { }

  /**
   * Resolve connectionId to default if not provided.
   * Falls back to default connection when available, otherwise returns undefined.
   */
  private resolveConnectionId(connectionId?: string): string | undefined {
    return connectionId || this.connectionRegistry.getDefaultId() || undefined;
  }

  /**
   * Generate a secure webhook secret
   */
  generateSecret(): string {
    return `whsec_${randomBytes(32).toString('hex')}`;
  }

  /**
   * Generate HMAC signature for webhook payload
   */
  generateSignature(payload: string, secret: string): string {
    return createHmac('sha256', secret)
      .update(payload)
      .digest('hex');
  }

  /**
   * Verify webhook signature
   */
  verifySignature(payload: string, signature: string, secret: string): boolean {
    const expectedSignature = this.generateSignature(payload, secret);
    return signature === expectedSignature;
  }

  /**
   * Validate that requested events are allowed for the user's license tier
   * @throws ForbiddenException if any events are not allowed
   */
  private validateEventTiers(events: WebhookEventType[]): void {
    // If no license service available, default to community tier
    const userTier: Tier = this.licenseService?.getLicenseTier() || Tier.community;

    // Check which events are not allowed
    const disallowedEvents = validateEventsForTier(events, userTier);

    if (disallowedEvents.length > 0) {
      const eventDetails = disallowedEvents.map(event => {
        const requiredTier = getRequiredTierForEvent(event);
        return `${event} (requires ${requiredTier.toUpperCase()} tier)`;
      }).join(', ');

      throw new ForbiddenException(
        `Your ${userTier.toUpperCase()} tier does not have access to the following events: ${eventDetails}. ` +
        `Please upgrade your license to subscribe to these events.`
      );
    }
  }

  /**
   * Validate a webhook URL for SSRF. With a private-network allowlist the DNS
   * check runs in every environment, matching the delivery-time guard, so a
   * webhook that saves also delivers.
   */
  private async assertSafeUrl(url: string): Promise<void> {
    const privateNetworkPolicy = webhookNetworkPolicy();
    await assertSafeOutboundUrl(url, {
      label: 'webhook URL',
      privateNetworkPolicy,
      privateHint: webhookPrivateHint(),
      resolveDns: privateNetworkPolicy ? 'always' : 'production',
    });
  }

  /**
   * Create a new webhook
   */
  async createWebhook(dto: CreateWebhookDto & { connectionId?: string }): Promise<Webhook> {
    // A webhook always belongs to one connection. An explicit connection must
    // be one the registry knows (retired cluster members included). With no
    // header and no default connection there is nothing to attach it to.
    // Connections can exist without a default, for example only cluster
    // members that were registered automatically, so the header is needed.
    if (dto.connectionId && !this.connectionRegistry.getConfig(dto.connectionId)) {
      throw new BadRequestException(`Unknown connection: ${dto.connectionId}`);
    }
    const connectionId = this.resolveConnectionId(dto.connectionId);
    if (!connectionId) {
      throw new BadRequestException(
        this.connectionRegistry.list().length === 0
          ? 'Add a connection before creating a webhook'
          : 'There is no default connection. Send the X-Connection-Id header',
      );
    }

    await this.assertSafeUrl(dto.url);

    // Validate event tier access
    this.validateEventTiers(dto.events);

    const payloadFormat = dto.payloadFormat ?? WebhookPayloadFormat.GENERIC;
    this.validateRoutingKey(payloadFormat, dto.routingKey);
    this.validatePagerDutyUrl(payloadFormat, dto.url);

    // Generate secret if not provided
    const secret = dto.secret || this.generateSecret();

    // Set default retry policy if not provided
    const retryPolicy = dto.retryPolicy || {
      maxRetries: 3,
      backoffMultiplier: 2,
      initialDelayMs: 1000,
      maxDelayMs: 60000,
    };

    const webhook = await this.storageClient.createWebhook({
      name: dto.name,
      url: dto.url,
      secret,
      enabled: dto.enabled ?? true,
      events: dto.events,
      headers: dto.headers || {},
      retryPolicy,
      deliveryConfig: dto.deliveryConfig,
      alertConfig: dto.alertConfig,
      thresholds: dto.thresholds,
      payloadFormat,
      routingKey: payloadFormat === WebhookPayloadFormat.PAGERDUTY ? dto.routingKey || undefined : undefined,
      connectionId,
    });

    this.logger.log(`Webhook created: ${webhook.id} - ${webhook.name}`);
    return webhook;
  }

  /**
   * Get a webhook by ID
   */
  async getWebhook(id: string): Promise<Webhook> {
    const webhook = await this.storageClient.getWebhook(id);
    if (!webhook) {
      throw new NotFoundException(`Webhook with ID ${id} not found`);
    }
    return webhook;
  }

  /**
   * Get webhook with redacted secret (for API responses)
   */
  async getWebhookRedacted(id: string): Promise<Webhook> {
    const webhook = await this.getWebhook(id);
    return this.redactSecret(webhook);
  }

  /**
   * Get all webhooks for the current instance
   * Falls back to default connection if no connectionId provided
   */
  async getAllWebhooks(connectionId?: string): Promise<Webhook[]> {
    return this.storageClient.getWebhooksByInstance(this.resolveConnectionId(connectionId));
  }

  /**
   * Get every webhook across all registered connections, plus webhooks with
   * no connection. Each webhook appears once.
   */
  async getWebhooksForAllConnections(): Promise<Webhook[]> {
    const connectionIds = this.connectionRegistry.list({ includeRetired: true }).map((c) => c.id);
    const lists = await Promise.all([
      this.storageClient.getWebhooksByInstance(undefined),
      ...connectionIds.map((id) => this.storageClient.getWebhooksByInstance(id)),
    ]);
    const byId = new Map<string, Webhook>();
    for (const webhook of lists.flat()) {
      if (!byId.has(webhook.id)) byId.set(webhook.id, webhook);
    }
    return [...byId.values()];
  }

  /**
   * Get all webhooks with redacted secrets (for API responses)
   */
  async getAllWebhooksRedacted(connectionId?: string): Promise<Webhook[]> {
    const webhooks = await this.getAllWebhooks(connectionId);
    return webhooks.map(webhook => this.redactSecret(webhook));
  }

  /**
   * Get webhooks subscribed to a specific event
   * @param event The event type to filter by
   * @param connectionId Optional connection ID to filter webhooks (falls back to default)
   */
  async getWebhooksByEvent(event: WebhookEventType, connectionId?: string): Promise<Webhook[]> {
    return this.storageClient.getWebhooksByEvent(event, this.resolveConnectionId(connectionId));
  }

  /**
   * Get webhooks for an event that are scoped to a connection, across all connections
   */
  async getScopedWebhooksByEvent(event: WebhookEventType): Promise<Webhook[]> {
    return this.storageClient.getScopedWebhooksByEvent(event);
  }

  /**
   * Update a webhook
   */
  async updateWebhook(id: string, dto: UpdateWebhookDto): Promise<Webhook> {
    // Validate URL if provided
    if (dto.url) {
      await this.assertSafeUrl(dto.url);
    }

    // Validate event tier access if events are being updated
    if (dto.events) {
      this.validateEventTiers(dto.events);
    }

    const existing = await this.storageClient.getWebhook(id);
    if (!existing) {
      throw new NotFoundException(`Webhook with ID ${id} not found`);
    }

    // GET responses carry redacted credentials. A client that edits a webhook
    // and sends the object back (the web UI does) must not overwrite the real
    // secret / routing key with the redacted placeholder.
    const updates: Omit<UpdateWebhookDto, 'routingKey'> & { routingKey?: string | null } = { ...dto };
    // '', null or the redacted form of the stored value means "keep the stored value".
    const redacted = this.redactSecret(existing);
    if (updates.secret === undefined || updates.secret === null || updates.secret === '' ||
        updates.secret === redacted.secret) delete updates.secret;
    if (updates.routingKey === undefined || updates.routingKey === null || updates.routingKey === '' ||
        (existing.routingKey !== undefined && updates.routingKey === redactRoutingKey(existing.routingKey))) {
      delete updates.routingKey;
    }

    const effectiveFormat = updates.payloadFormat ?? existing.payloadFormat ?? WebhookPayloadFormat.GENERIC;
    this.validateRoutingKey(effectiveFormat, updates.routingKey ?? existing.routingKey);
    this.validatePagerDutyUrl(effectiveFormat, updates.url ?? existing.url);
    if (effectiveFormat !== WebhookPayloadFormat.PAGERDUTY) {
      // A key only means something to PagerDuty: drop a sent one, clear a stored one.
      delete updates.routingKey;
      if (existing.routingKey) updates.routingKey = null;
    }

    const updated = await this.storageClient.updateWebhook(id, updates);
    if (!updated) {
      throw new NotFoundException(`Webhook with ID ${id} not found`);
    }

    this.logger.log(`Webhook updated: ${id}`);
    return updated;
  }

  /**
   * Delete a webhook
   */
  async deleteWebhook(id: string): Promise<void> {
    const deleted = await this.storageClient.deleteWebhook(id);
    if (!deleted) {
      throw new NotFoundException(`Webhook with ID ${id} not found`);
    }

    this.logger.log(`Webhook deleted: ${id}`);
  }

  /**
   * Get webhook deliveries
   */
  async getDeliveries(webhookId: string, limit: number = 100, offset: number = 0): Promise<WebhookDelivery[]> {
    return this.storageClient.getDeliveriesByWebhook(webhookId, limit, offset);
  }

  /**
   * Get a single delivery by ID
   */
  async getDelivery(id: string): Promise<WebhookDelivery> {
    const delivery = await this.storageClient.getDelivery(id);
    if (!delivery) {
      throw new NotFoundException(`Delivery with ID ${id} not found`);
    }
    return delivery;
  }

  /**
   * Get allowed and locked events for the user's tier
   */
  getAllowedEvents(): {
    tier: Tier;
    allowedEvents: WebhookEventType[];
    lockedEvents: WebhookEventType[];
  } {
    const tier: Tier = this.licenseService?.getLicenseTier() || Tier.community;
    const allowedEvents = getEventsForTier(tier);
    const lockedEvents = getLockedEventsForTier(tier);

    return {
      tier,
      allowedEvents,
      lockedEvents,
    };
  }

  /** PagerDuty's own Events hosts are https only; other hosts (relays, proxies) are left alone. */
  private validatePagerDutyUrl(payloadFormat: WebhookPayloadFormat, url: string): void {
    if (
      payloadFormat === WebhookPayloadFormat.PAGERDUTY &&
      hasPagerDutyEventsHost(url) &&
      new URL(url).protocol !== 'https:'
    ) {
      throw new BadRequestException('PagerDuty webhooks must use https://');
    }
  }

  /**
   * A PagerDuty webhook cannot deliver without a routing key, and any key that
   * is supplied must have PagerDuty's shape, whatever the format.
   */
  private validateRoutingKey(payloadFormat: WebhookPayloadFormat, routingKey: string | undefined): void {
    if (routingKey !== undefined && routingKey !== '' && !isValidPagerDutyRoutingKey(routingKey)) {
      throw new BadRequestException(
        'routingKey must be a PagerDuty integration key (32 letters and digits)',
      );
    }
    if (payloadFormat === WebhookPayloadFormat.PAGERDUTY && !routingKey) {
      throw new BadRequestException(
        'routingKey is required for the pagerduty payload format (PagerDuty service > Integrations > Events API v2 > Integration Key)',
      );
    }
  }

  /**
   * Redact webhook secret (and PagerDuty routing key) for API responses
   * Shows only a small prefix to help identify the secret without revealing it
   */
  redactSecret(webhook: Webhook): Webhook {
    const redacted: Webhook = { ...webhook };
    if (webhook.routingKey) {
      redacted.routingKey = redactRoutingKey(webhook.routingKey);
    }
    if (!webhook.secret) {
      return redacted;
    }

    const secret = webhook.secret;
    if (secret.startsWith('whsec_')) {
      // For whsec_ prefixed secrets, show prefix + up to 4 chars
      const rest = secret.slice(6);
      const visibleChars = Math.min(4, rest.length);
      redacted.secret = `whsec_${rest.substring(0, visibleChars)}***`;
    } else {
      // For other secrets, show 2-4 chars based on length
      const visibleChars = secret.length < 8 ? 2 : 4;
      redacted.secret = `${secret.substring(0, Math.min(visibleChars, secret.length))}***`;
    }

    return redacted;
  }

  /**
   * Prune old deliveries (called by background job)
   */
  async pruneOldDeliveries(retentionDays: number = 30): Promise<number> {
    const cutoffTimestamp = Date.now() - (retentionDays * 24 * 60 * 60 * 1000);
    const pruned = await this.storageClient.pruneOldDeliveries(cutoffTimestamp);

    if (pruned > 0) {
      this.logger.log(`Pruned ${pruned} old webhook deliveries older than ${retentionDays} days`);
    }

    return pruned;
  }
}
