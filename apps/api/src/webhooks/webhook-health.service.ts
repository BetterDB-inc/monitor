import { Injectable, Inject, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import type { Webhook, WebhookDelivery } from '@betterdb/shared';
import { DeliveryStatus } from '@betterdb/shared';
import { StoragePort } from '../common/interfaces/storage-port.interface';
import { WebhooksService } from './webhooks.service';

interface WebhookHealthMetrics {
  webhookId: string;
  successRate: number;
  totalDeliveries: number;
  successfulDeliveries: number;
  failedDeliveries: number;
  lastDeliveryAt?: number;
  consecutiveFailures: number;
  isHealthy: boolean;
  /**
   * The webhook's updatedAt when it was assessed. The sweep rereads the
   * webhook before disabling it and skips the disable if this changed.
   */
  webhookUpdatedAt?: number;
  /**
   * True when the deliveries could not be read. Health is unknown then, so
   * the sweep must not auto-disable the webhook.
   */
  assessmentFailed?: boolean;
}

// Deliveries that reached a final outcome. Pending and retrying deliveries
// have no outcome yet, so they do not count towards the success rate.
const FINISHED_STATUSES: ReadonlySet<DeliveryStatus> = new Set([
  DeliveryStatus.SUCCESS,
  DeliveryStatus.FAILED,
  DeliveryStatus.DEAD_LETTER,
]);

// Deliveries that ended without success, for the success-rate rule. 5xx
// responses and timeouts end as DEAD_LETTER once their retries run out, so it
// counts as a failure there. The consecutive-failures rule counts only FAILED:
// a receiver outage dead-letters every event sent during it, so an outage never
// adds to the run of 5. It still counts against the success rate, so on a busy
// webhook an outage that fills more than half of the last 100 finished
// deliveries disables it.
const FAILURE_STATUSES: ReadonlySet<DeliveryStatus> = new Set([
  DeliveryStatus.FAILED,
  DeliveryStatus.DEAD_LETTER,
]);

@Injectable()
export class WebhookHealthService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WebhookHealthService.name);
  private healthCheckInterval: NodeJS.Timeout | null = null;

  // Health check interval (5 minutes)
  // Balances proactive monitoring vs. database/CPU overhead
  // - 5 minutes is frequent enough to catch issues quickly
  // - Infrequent enough to not burden database with constant queries
  // - For 1000 webhooks, this is 1000 queries every 5 minutes = 3.3 QPS (acceptable)
  private readonly HEALTH_CHECK_INTERVAL_MS = 5 * 60 * 1000;

  // Unhealthy success rate threshold (50%)
  // Webhooks with <50% success rate are considered unhealthy
  // - 50% is conservative (catches clearly broken webhooks)
  // - Prevents false positives from transient issues (one-off failures OK)
  // - Combined with consecutive failures for more aggressive detection
  private readonly UNHEALTHY_SUCCESS_RATE_THRESHOLD = 0.5;

  // Minimum finished deliveries for the success-rate rule (10)
  // The window starts at the last update or 24 hours ago, so it can hold very
  // few deliveries. One failure out of one is a 0% success rate, which says
  // little. Below this sample only the consecutive-failures rule can disable.
  private readonly MIN_SUCCESS_RATE_SAMPLE = 10;

  // Consecutive failures threshold (5 failures)
  // Webhooks with 5+ consecutive failures are considered unhealthy (even if historical success rate >50%)
  // - 5 consecutive = likely persistent issue, not transient network blip
  // - Catches newly-broken webhooks faster than success rate alone
  // - Example: 95 successes, then 5 failures = 95% success rate but still unhealthy
  private readonly UNHEALTHY_CONSECUTIVE_FAILURES_THRESHOLD = 5;

  // Sample size for health check (100 deliveries)
  // Only considers last 100 deliveries per webhook for health calculation
  // - 100 is statistically significant for success rate (±10% margin of error at 95% CI)
  // - Keeps query performance reasonable (indexed query with LIMIT 100)
  // - Recent deliveries more relevant than ancient history
  private readonly HEALTH_CHECK_SAMPLE_SIZE = 100;

  // Assessment window (24 hours)
  // Only deliveries from the last 24 hours count, so an old outage does not
  // disable a webhook that has since recovered. Deliveries created before the
  // webhook was last updated are also ignored (see checkWebhookHealth).
  private readonly HEALTH_CHECK_WINDOW_MS = 24 * 60 * 60 * 1000;

  // Auto-disable unhealthy webhooks
  // When true, automatically disables webhooks that fail health checks
  // - Prevents resource waste on persistently failing webhooks
  // - Reduces noise in logs from repeated failures
  // - Users can manually re-enable after fixing their endpoint
  private readonly AUTO_DISABLE_ENABLED = true;

  constructor(
    @Inject('STORAGE_CLIENT') private readonly storageClient: StoragePort,
    private readonly webhooksService: WebhooksService,
  ) {}

  async onModuleInit() {
    this.logger.log('Starting webhook health monitor service');
    this.startHealthMonitor();
  }

  onModuleDestroy() {
    this.logger.log('Stopping webhook health monitor service');
    this.stopHealthMonitor();
  }

  /**
   * Start the health monitor background job
   */
  private startHealthMonitor(): void {
    this.healthCheckInterval = setInterval(() => {
      this.checkAllWebhooksHealth().catch(error => {
        this.logger.error('Error in health monitor:', error);
      });
    }, this.HEALTH_CHECK_INTERVAL_MS);

    // Run immediately on start
    this.checkAllWebhooksHealth().catch(error => {
      this.logger.error('Error in initial health check:', error);
    });
  }

  /**
   * Stop the health monitor
   */
  private stopHealthMonitor(): void {
    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = null;
    }
  }

  /**
   * Check health of all webhooks
   */
  async checkAllWebhooksHealth(): Promise<void> {
    try {
      const webhooks = await this.webhooksService.getWebhooksForAllConnections();

      if (webhooks.length === 0) {
        this.logger.debug('No webhooks to monitor');
        return;
      }

      this.logger.debug(`Checking health of ${webhooks.length} webhook(s)`);

      // Check health for each webhook
      const healthChecks = await Promise.all(
        webhooks.map(webhook => this.checkWebhookHealth(webhook))
      );

      // Auto-disable unhealthy webhooks if enabled
      if (this.AUTO_DISABLE_ENABLED) {
        const unhealthyWebhooks = healthChecks.filter(
          metrics => !metrics.isHealthy && !metrics.assessmentFailed,
        );

        for (const metrics of unhealthyWebhooks) {
          await this.handleUnhealthyWebhook(metrics);
        }
      }

    } catch (error) {
      this.logger.error('Failed to check webhooks health:', error);
    }
  }

  /**
   * Check health of a single webhook
   */
  async checkWebhookHealth(webhook: Webhook): Promise<WebhookHealthMetrics> {
    try {
      // Get recent deliveries for health assessment
      const deliveries = await this.storageClient.getDeliveriesByWebhook(
        webhook.id,
        this.HEALTH_CHECK_SAMPLE_SIZE
      );

      // Only judge deliveries made since the webhook was last updated. Every
      // update, including re-enabling it, sets updatedAt, so failures from
      // before the user fixed and re-enabled the webhook do not disable it
      // again on the next sweep.
      const since = Math.max(webhook.updatedAt ?? 0, Date.now() - this.HEALTH_CHECK_WINDOW_MS);
      const recent = deliveries.filter(d => d.createdAt >= since);
      const finished = recent.filter(d => FINISHED_STATUSES.has(d.status));

      if (finished.length === 0) {
        return {
          webhookId: webhook.id,
          successRate: 1.0, // No finished deliveries = healthy by default
          totalDeliveries: 0,
          successfulDeliveries: 0,
          failedDeliveries: 0,
          consecutiveFailures: 0,
          isHealthy: true,
          webhookUpdatedAt: webhook.updatedAt,
        };
      }

      // Calculate metrics
      const successfulDeliveries = finished.filter(d => d.status === DeliveryStatus.SUCCESS).length;
      const failedDeliveries = finished.filter(d => FAILURE_STATUSES.has(d.status)).length;
      const totalDeliveries = finished.length;
      const successRate = successfulDeliveries / totalDeliveries;

      // Check for consecutive failures
      const consecutiveFailures = this.countConsecutiveFailures(recent);

      // Determine health status. The success rate only counts once the
      // window holds enough finished deliveries.
      const lowSuccessRate =
        totalDeliveries >= this.MIN_SUCCESS_RATE_SAMPLE &&
        successRate < this.UNHEALTHY_SUCCESS_RATE_THRESHOLD;
      const isHealthy =
        !lowSuccessRate &&
        consecutiveFailures < this.UNHEALTHY_CONSECUTIVE_FAILURES_THRESHOLD;

      const lastDeliveryAt = deliveries[0]?.createdAt;

      return {
        webhookId: webhook.id,
        successRate,
        totalDeliveries,
        successfulDeliveries,
        failedDeliveries,
        lastDeliveryAt,
        consecutiveFailures,
        isHealthy,
        webhookUpdatedAt: webhook.updatedAt,
      };

    } catch (error) {
      // A failed read says nothing about the endpoint. Report the health as
      // unknown so the sweep leaves the webhook alone.
      this.logger.error(`Failed to check health for webhook ${webhook.id}; skipping auto-disable:`, error);
      return {
        webhookId: webhook.id,
        successRate: 0,
        totalDeliveries: 0,
        successfulDeliveries: 0,
        failedDeliveries: 0,
        consecutiveFailures: 0,
        isHealthy: false,
        assessmentFailed: true,
      };
    }
  }

  /**
   * Count consecutive failures from most recent deliveries
   */
  private countConsecutiveFailures(deliveries: WebhookDelivery[]): number {
    // Sort by creation time (newest first)
    const sorted = [...deliveries].sort((a, b) => b.createdAt - a.createdAt);

    let consecutiveFailures = 0;
    for (const delivery of sorted) {
      if (delivery.status === DeliveryStatus.FAILED) {
        consecutiveFailures++;
      } else if (delivery.status === DeliveryStatus.SUCCESS) {
        break;
      }
    }

    return consecutiveFailures;
  }

  /**
   * Handle unhealthy webhook
   */
  private async handleUnhealthyWebhook(metrics: WebhookHealthMetrics): Promise<void> {
    try {
      const webhook = await this.webhooksService.getWebhook(metrics.webhookId);

      // Skip if already disabled
      if (!webhook.enabled) {
        return;
      }

      // The webhook changed after it was assessed (for example the user fixed
      // the URL or re-enabled it). The metrics are stale, so leave it alone and
      // let the next sweep judge it again.
      if (webhook.updatedAt !== metrics.webhookUpdatedAt) {
        this.logger.log(
          `Webhook ${webhook.id} changed since its health was assessed; skipping auto-disable this sweep`,
        );
        return;
      }

      this.logger.warn(
        `Webhook ${webhook.id} (${webhook.name}) is unhealthy: ` +
        `success rate ${(metrics.successRate * 100).toFixed(1)}%, ` +
        `${metrics.consecutiveFailures} consecutive failures. ` +
        `Auto-disabling webhook.`
      );

      // Disable the webhook
      await this.webhooksService.updateWebhook(webhook.id, { enabled: false });

      this.logger.log(`Webhook ${webhook.id} has been automatically disabled due to poor health`);

    } catch (error) {
      this.logger.error(`Failed to handle unhealthy webhook ${metrics.webhookId}:`, error);
    }
  }

  /**
   * Get health metrics for a specific webhook
   */
  async getWebhookHealthMetrics(webhookId: string): Promise<WebhookHealthMetrics> {
    const webhook = await this.webhooksService.getWebhook(webhookId);
    return this.checkWebhookHealth(webhook);
  }

  /**
   * Get health metrics for all webhooks
   */
  async getAllWebhookHealthMetrics(): Promise<WebhookHealthMetrics[]> {
    const webhooks = await this.webhooksService.getWebhooksForAllConnections();
    return Promise.all(webhooks.map(webhook => this.checkWebhookHealth(webhook)));
  }

  /**
   * Get health summary statistics
   */
  async getHealthSummary(): Promise<{
    totalWebhooks: number;
    healthyWebhooks: number;
    unhealthyWebhooks: number;
    disabledWebhooks: number;
    overallSuccessRate: number;
  }> {
    const webhooks = await this.webhooksService.getWebhooksForAllConnections();
    const metrics = await Promise.all(webhooks.map(webhook => this.checkWebhookHealth(webhook)));

    const healthyWebhooks = metrics.filter(m => m.isHealthy).length;
    const unhealthyWebhooks = metrics.filter(m => !m.isHealthy).length;
    const disabledWebhooks = webhooks.filter(w => !w.enabled).length;

    const totalSuccessful = metrics.reduce((sum, m) => sum + m.successfulDeliveries, 0);
    const totalDeliveries = metrics.reduce((sum, m) => sum + m.totalDeliveries, 0);
    const overallSuccessRate = totalDeliveries > 0 ? totalSuccessful / totalDeliveries : 1.0;

    return {
      totalWebhooks: webhooks.length,
      healthyWebhooks,
      unhealthyWebhooks,
      disabledWebhooks,
      overallSuccessRate,
    };
  }
}
