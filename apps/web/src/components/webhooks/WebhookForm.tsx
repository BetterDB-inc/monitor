import { useState, useEffect } from 'react';
import { Webhook, WebhookFormData, WebhookEventType, WebhookThresholds } from '../../types/webhooks';
import {
  Tier,
  getEventsByTierCategory,
  isEventAllowedForTier,
  suggestPayloadFormatForUrl,
  isPagerDutyEventsUrl,
  WebhookEventType as WebhookEventTypeEnum,
  WebhookPayloadFormat,
  PAGERDUTY_EVENTS_URL,
  resolvingEventFor,
} from '@betterdb/shared';
import { Card } from '../ui/card';
import { licenseApi } from '../../api/license';

// Chat vendors whose URL must never receive a PagerDuty integration key.
const OTHER_VENDOR_FORMATS = new Set<WebhookPayloadFormat>([
  WebhookPayloadFormat.SLACK,
  WebhookPayloadFormat.DISCORD,
  WebhookPayloadFormat.TEAMS,
  WebhookPayloadFormat.GOOGLE_CHAT,
]);

// Events that have configurable thresholds
const THRESHOLD_EVENTS: WebhookEventType[] = [
  WebhookEventTypeEnum.MEMORY_CRITICAL,
  WebhookEventTypeEnum.CONNECTION_CRITICAL,
  WebhookEventTypeEnum.COMPLIANCE_ALERT,
  WebhookEventTypeEnum.SLOWLOG_THRESHOLD,
  WebhookEventTypeEnum.REPLICATION_LAG,
  WebhookEventTypeEnum.LATENCY_SPIKE,
  WebhookEventTypeEnum.CONNECTION_SPIKE,
];

function hasThresholdEvents(events?: WebhookEventType[]): boolean {
  return events?.some(e => THRESHOLD_EVENTS.includes(e)) ?? false;
}

const FORMAT_PLACEHOLDERS: Record<WebhookPayloadFormat, string> = {
  [WebhookPayloadFormat.GENERIC]: 'https://api.example.com/webhooks',
  [WebhookPayloadFormat.SLACK]: 'https://hooks.slack.com/services/...',
  [WebhookPayloadFormat.DISCORD]: 'https://discord.com/api/webhooks/...',
  [WebhookPayloadFormat.PAGERDUTY]: PAGERDUTY_EVENTS_URL,
  [WebhookPayloadFormat.TEAMS]: 'https://prod-00.westus.logic.azure.com:443/workflows/...',
  [WebhookPayloadFormat.GOOGLE_CHAT]: 'https://chat.googleapis.com/v1/spaces/.../messages?key=...',
};

const FORMAT_LABELS: Record<WebhookPayloadFormat, string> = {
  [WebhookPayloadFormat.GENERIC]: 'Generic JSON',
  [WebhookPayloadFormat.SLACK]: 'Slack (Block Kit)',
  [WebhookPayloadFormat.DISCORD]: 'Discord (embed)',
  [WebhookPayloadFormat.PAGERDUTY]: 'PagerDuty (Events API v2)',
  [WebhookPayloadFormat.TEAMS]: 'Microsoft Teams (Workflows)',
  [WebhookPayloadFormat.GOOGLE_CHAT]: 'Google Chat (card)',
};

function cleanEmptyObjects(data: WebhookFormData): WebhookFormData {
  const cleaned = { ...data };

  if (cleaned.deliveryConfig && Object.keys(cleaned.deliveryConfig).length === 0) {
    delete cleaned.deliveryConfig;
  }
  if (cleaned.alertConfig && Object.keys(cleaned.alertConfig).length === 0) {
    delete cleaned.alertConfig;
  }
  if (cleaned.thresholds && Object.keys(cleaned.thresholds).length === 0) {
    delete cleaned.thresholds;
  }

  return cleaned;
}

interface WebhookFormProps {
  webhook?: Webhook;
  onSubmit: (data: WebhookFormData) => Promise<void>;
  onCancel: () => void;
}

// Human-readable event labels
const EVENT_LABELS: Record<WebhookEventType, string> = {
  'instance.down': 'Instance Down',
  'instance.up': 'Instance Up',
  'memory.critical': 'Memory Critical',
  'connection.critical': 'Connection Critical',
  'client.blocked': 'Client Blocked',
  'writes.rejected': 'Writes Rejected',
  'writes.recovered': 'Writes Recovered',
  'anomaly.detected': 'Anomaly Detected',
  'anomaly.sequence.detected': 'Anomaly Sequence Detected',
  'slowlog.threshold': 'Slowlog Threshold',
  'replication.lag': 'Replication Lag',
  'replication.divergence': 'Replication Divergence',
  'replication.recovered': 'Replication Recovered',
  'cluster.failover': 'Cluster Failover',
  'cluster.bus.corruption': 'Cluster Bus Corruption',
  'cluster.demoted.writes': 'Writes to Demoted Master',
  'failover.started': 'Failover Started',
  'failover.completed': 'Failover Completed',
  'data.loss.detected': 'Data Loss Detected',
  'latency.regression.detected': 'Latency Regression Detected',
  'retry_amplification.detected': 'Retry Amplification Detected',
  'placement.action.proposed': 'Placement Action Proposed',
  'placement.action.started': 'Placement Action Started',
  'placement.action.completed': 'Placement Action Verified',
  'placement.action.rolled_back': 'Placement Action Rolled Back',
  'placement.mode.changed': 'Placement Mode Changed',
  'action.auto.dropped': 'Action Auto Dropped',
  'scale.recommended': 'Scaling Recommended',
  'scale.recommendation_cleared': 'Scaling Recommendation Cleared',
  'latency.spike': 'Latency Spike',
  'connection.spike': 'Connection Spike',
  'audit.policy.violation': 'Audit Policy Violation',
  'compliance.alert': 'Compliance Alert',
  'acl.violation': 'ACL Violation',
  'acl.modified': 'ACL Modified',
  'config.changed': 'Config Changed',
  'metric_forecast.limit': 'Metric Forecast Limit',
  'scaling_readiness.low': 'Scaling Readiness Low',
  'kv_cache.hit_rate_low': 'KV cache hit rate low',
  'kv_cache.eviction_risk': 'KV cache eviction risk',
  'inference.sla.breach': 'Inference SLA Breach',
  'cve.critical_detected': 'CVE Critical Detected',
  'cve.kev_detected': 'CVE KEV Detected',
  'monitor.session.started': 'MONITOR Session Started',
  'monitor.session.completed': 'MONITOR Session Completed',
  'monitor.session.truncated': 'MONITOR Session Truncated',
  'monitor.session.skipped': 'MONITOR Session Skipped',
  'monitor.trigger.created': 'MONITOR Trigger Created',
};

// Tier display names
const TIER_DISPLAY: Record<Tier, string> = {
  [Tier.community]: 'Community',
  [Tier.pro]: 'Pro',
  [Tier.enterprise]: 'Enterprise',
};

export function WebhookForm({ webhook, onSubmit, onCancel }: WebhookFormProps) {
  const [formData, setFormData] = useState<WebhookFormData>({
    name: '',
    url: '',
    secret: '',
    enabled: true,
    events: [],
    headers: {},
    payloadFormat: WebhookPayloadFormat.GENERIC,
    retryPolicy: {
      maxRetries: 3,
      backoffMultiplier: 2,
      initialDelayMs: 1000,
      maxDelayMs: 60000,
    },
    deliveryConfig: {},
    alertConfig: {},
    thresholds: {},
  });
  const [customHeaders, setCustomHeaders] = useState<Array<{ key: string; value: string }>>([]);
  const [submitting, setSubmitting] = useState(false);
  const [userTier, setUserTier] = useState<Tier>(Tier.community);
  const [loadingTier, setLoadingTier] = useState(true);

  useEffect(() => {
    // Fetch user's license tier
    const fetchTier = async () => {
      try {
        const license = await licenseApi.getStatus();
        setUserTier(license.tier);
      } catch (error) {
        console.error('Failed to fetch license status:', error);
        // Default to community tier on error
        setUserTier(Tier.community);
      } finally {
        setLoadingTier(false);
      }
    };
    fetchTier();
  }, []);

  useEffect(() => {
    if (webhook) {
      setFormData({
        name: webhook.name,
        url: webhook.url,
        secret: webhook.secret,
        enabled: webhook.enabled,
        events: webhook.events,
        headers: webhook.headers || {},
        payloadFormat: webhook.payloadFormat ?? WebhookPayloadFormat.GENERIC,
        // Redacted by the API; sending it back unchanged keeps the stored key.
        routingKey: webhook.routingKey,
        retryPolicy: webhook.retryPolicy,
        deliveryConfig: webhook.deliveryConfig ?? {},
        alertConfig: webhook.alertConfig ?? {},
        thresholds: webhook.thresholds ?? {},
      });

      if (webhook.headers) {
        setCustomHeaders(
          Object.entries(webhook.headers).map(([key, value]) => ({ key, value }))
        );
      }
    }
  }, [webhook]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    try {
      setSubmitting(true);

      // Convert custom headers array to object
      const headers: Record<string, string> = {};
      customHeaders.forEach(({ key, value }) => {
        if (key && value) {
          headers[key] = value;
        }
      });

      // Clean empty objects before submitting
      const payload = cleanEmptyObjects({
        ...formData,
        headers: Object.keys(headers).length > 0 ? headers : undefined,
      });

      await onSubmit(payload);
    } catch (error) {
      console.error('Failed to submit webhook:', error);
      alert('Failed to save webhook. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleEventToggle = (event: WebhookEventType) => {
    // Prevent toggling locked events
    if (!isEventAllowedForTier(event, userTier)) {
      return;
    }

    setFormData((prev) => ({
      ...prev,
      events: prev.events.includes(event)
        ? prev.events.filter((e) => e !== event)
        : [...prev.events, event],
    }));
  };

  const addHeader = () => {
    setCustomHeaders([...customHeaders, { key: '', value: '' }]);
  };

  const removeHeader = (index: number) => {
    setCustomHeaders(customHeaders.filter((_, i) => i !== index));
  };

  const updateHeader = (index: number, field: 'key' | 'value', value: string) => {
    const updated = [...customHeaders];
    updated[index][field] = value;
    setCustomHeaders(updated);
  };

  const updateThreshold = (key: keyof WebhookThresholds, value: string) => {
    setFormData({
      ...formData,
      thresholds: {
        ...formData.thresholds,
        [key]: value ? parseInt(value) : undefined,
      },
    });
  };

  const suggestedFormat = formData.url ? suggestPayloadFormatForUrl(formData.url) : undefined;
  const showFormatHint = !!suggestedFormat && suggestedFormat !== formData.payloadFormat;
  const isPagerDuty = formData.payloadFormat === WebhookPayloadFormat.PAGERDUTY;
  // A PagerDuty incident only closes on its recovery event; flag openers whose
  // resolver is not subscribed so incidents are not left open forever.
  const missingResolvers = isPagerDuty
    ? formData.events
        .map((event) => resolvingEventFor(event))
        .filter((resolver): resolver is WebhookEventType => resolver !== undefined && !formData.events.includes(resolver))
    : [];

  const handleFormatChange = (payloadFormat: WebhookPayloadFormat) => {
    setFormData((prev) => {
      // PagerDuty has one well-known endpoint; fill it in rather than make users look it up,
      // and never leave the integration key pointed at another chat vendor's URL.
      const suggested = prev.url ? suggestPayloadFormatForUrl(prev.url) : undefined;
      const url =
        payloadFormat === WebhookPayloadFormat.PAGERDUTY &&
        (prev.url === '' || (suggested !== undefined && OTHER_VENDOR_FORMATS.has(suggested)))
          ? PAGERDUTY_EVENTS_URL
          : prev.url;
      if (payloadFormat !== WebhookPayloadFormat.PAGERDUTY) {
        // Leaving PagerDuty: don't keep its endpoint or integration key.
        return {
          ...prev,
          payloadFormat,
          url: isPagerDutyEventsUrl(prev.url) ? '' : prev.url,
          routingKey: undefined,
        };
      }
      return { ...prev, payloadFormat, url };
    });
  };

  return (
    <form onSubmit={handleSubmit}>
      <Card className="p-6">
        <h2 className="text-xl font-semibold mb-4">
          {webhook ? 'Edit Webhook' : 'Create Webhook'}
        </h2>

        <div className="space-y-4">
          {/* Basic Info */}
          <div>
            <label className="block text-sm font-medium mb-1">Name *</label>
            <input
              type="text"
              required
              value={formData.name}
              onChange={(e) => setFormData({ ...formData, name: e.target.value })}
              className="w-full px-3 py-2 border rounded-md"
              placeholder="Production Alerts"
            />
          </div>

          <div>
            <label className="block text-sm font-medium mb-1">URL *</label>
            <input
              type="url"
              required
              value={formData.url}
              onChange={(e) => setFormData({ ...formData, url: e.target.value })}
              className="w-full px-3 py-2 border rounded-md"
              placeholder={FORMAT_PLACEHOLDERS[formData.payloadFormat ?? WebhookPayloadFormat.GENERIC]}
            />
            {isPagerDuty && formData.url !== '' && !isPagerDutyEventsUrl(formData.url) && (
              <p className="text-xs text-yellow-600 dark:text-yellow-500 mt-1">
                The PagerDuty integration key is sent in the body to this URL. Use{' '}
                https://events.pagerduty.com/v2/enqueue (or events.eu.pagerduty.com) unless this is your own relay.
              </p>
            )}
            {showFormatHint && (
              <p className="text-xs text-primary mt-1">
                This looks like a {suggestedFormat} URL.{' '}
                <button
                  type="button"
                  className="underline"
                  onClick={() => handleFormatChange(suggestedFormat)}
                >
                  Use {suggestedFormat} format
                </button>
              </p>
            )}
          </div>

          <div>
            <label className="block text-sm font-medium mb-1">Payload format</label>
            <select
              aria-label="Payload format"
              value={formData.payloadFormat ?? WebhookPayloadFormat.GENERIC}
              onChange={(e) => handleFormatChange(e.target.value as WebhookPayloadFormat)}
              className="w-full px-3 py-2 border rounded-md dark:[color-scheme:dark]"
            >
              {Object.values(WebhookPayloadFormat).map((format) => (
                <option key={format} className="bg-card text-card-foreground" value={format}>
                  {FORMAT_LABELS[format]}
                </option>
              ))}
            </select>
            <p className="text-xs text-muted-foreground mt-1">
              Slack, Discord, Teams and Google Chat render rich messages. PagerDuty opens an incident and resolves it
              when the matching recovery event arrives (instance up, writes recovered, failover
              completed). Generic sends the raw BetterDB event JSON.
            </p>
          </div>

          {isPagerDuty && (
            <div>
              <label htmlFor="routing-key" className="block text-sm font-medium mb-1">
                Integration key *
              </label>
              <input
                id="routing-key"
                type="text"
                required={!webhook?.routingKey}
                autoComplete="off"
                value={formData.routingKey || ''}
                onChange={(e) => setFormData({ ...formData, routingKey: e.target.value.trim() })}
                className="w-full px-3 py-2 border rounded-md font-mono"
                placeholder="32-character Events API v2 integration key"
              />
              <p className="text-xs text-muted-foreground mt-1">
                PagerDuty service → Integrations → Events API v2 → Integration Key. Stored redacted;
                leave it as shown to keep the current key.
              </p>
            </div>
          )}

          <div>
            <label className="block text-sm font-medium mb-1">Secret (optional)</label>
            <input
              type="text"
              value={formData.secret || ''}
              onChange={(e) => setFormData({ ...formData, secret: e.target.value })}
              className="w-full px-3 py-2 border rounded-md"
              placeholder="wh_secret_abc123"
            />
            <p className="text-xs text-muted-foreground mt-1">
              Used for HMAC signature verification (X-Webhook-Signature header)
            </p>
          </div>

          <div className="flex items-center">
            <input
              type="checkbox"
              id="enabled"
              checked={formData.enabled}
              onChange={(e) => setFormData({ ...formData, enabled: e.target.checked })}
              className="mr-2"
            />
            <label htmlFor="enabled" className="text-sm font-medium">
              Enable webhook
            </label>
          </div>

          {/* Events */}
          <div>
            <label className="block text-sm font-medium mb-2">Events to Subscribe *</label>
            {missingResolvers.length > 0 && (
              <p className="text-xs text-yellow-600 mb-2" data-testid="missing-resolvers">
                Also subscribe to {missingResolvers.map((event) => EVENT_LABELS[event]).join(', ')} so PagerDuty
                resolves these incidents automatically.
              </p>
            )}
            {loadingTier ? (
              <div className="border rounded-md p-4 text-center text-sm text-muted-foreground">
                Loading available events...
              </div>
            ) : (
              <div className="border rounded-md p-3 max-h-96 overflow-y-auto space-y-4">
                {(Object.entries(getEventsByTierCategory()) as [Tier, WebhookEventType[]][]).map(
                  ([tier, events]) => {
                    const tierAllowed = isEventAllowedForTier(events[0] || 'instance.down' as WebhookEventType, userTier);

                    return (
                      <div key={tier}>
                        <div className="flex items-center justify-between mb-2">
                          <h4 className="text-xs font-semibold text-foreground uppercase tracking-wide">
                            {TIER_DISPLAY[tier]} Tier
                          </h4>
                          {!tierAllowed && (
                            <span className="text-xs px-2 py-0.5 bg-yellow-100 text-yellow-800 rounded">
                              Requires {TIER_DISPLAY[tier]}
                            </span>
                          )}
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                          {events.map((event) => {
                            const isAllowed = isEventAllowedForTier(event, userTier);
                            const isChecked = formData.events.includes(event);

                            return (
                              <label
                                key={event}
                                className={`flex items-center space-x-2 p-2 rounded ${
                                  isAllowed
                                    ? 'cursor-pointer hover:bg-muted'
                                    : 'cursor-not-allowed opacity-60 bg-muted'
                                }`}
                              >
                                <input
                                  type="checkbox"
                                  checked={isChecked}
                                  disabled={!isAllowed}
                                  onChange={() => handleEventToggle(event)}
                                  className={!isAllowed ? 'cursor-not-allowed' : ''}
                                />
                                <span className="text-sm flex-1">
                                  {EVENT_LABELS[event]}
                                </span>
                                {!isAllowed && (
                                  <svg
                                    className="w-4 h-4 text-muted-foreground"
                                    fill="currentColor"
                                    viewBox="0 0 20 20"
                                  >
                                    <path
                                      fillRule="evenodd"
                                      d="M5 9V7a5 5 0 0110 0v2a2 2 0 012 2v5a2 2 0 01-2 2H5a2 2 0 01-2-2v-5a2 2 0 012-2zm8-2v2H7V7a3 3 0 016 0z"
                                      clipRule="evenodd"
                                    />
                                  </svg>
                                )}
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    );
                  }
                )}

                {/* Upgrade CTA */}
                {userTier !== Tier.enterprise && (
                  <div className="mt-4 p-3 bg-primary/5 border border-primary/20 rounded-md">
                    <p className="text-sm text-primary">
                      {userTier === Tier.community && (
                        <>
                          <strong>Unlock more events:</strong> Register free to unlock all monitoring, compliance, and audit events.
                        </>
                      )}
                      {userTier === Tier.pro && (
                        <>
                          <strong>Unlock Enterprise events:</strong> Register free to unlock compliance alerts, audit policy violations, and more.
                        </>
                      )}
                    </p>
                  </div>
                )}
              </div>
            )}
            {formData.events.length === 0 && (
              <p className="text-xs text-destructive mt-1">Please select at least one event</p>
            )}
          </div>

          {/* Custom Headers */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <label className="block text-sm font-medium">Custom Headers</label>
              <button
                type="button"
                onClick={addHeader}
                className="text-sm text-primary hover:text-primary/90"
              >
                + Add Header
              </button>
            </div>
            <div className="space-y-2">
              {customHeaders.map((header, index) => (
                <div key={index} className="flex gap-2">
                  <input
                    type="text"
                    value={header.key}
                    onChange={(e) => updateHeader(index, 'key', e.target.value)}
                    className="flex-1 px-3 py-2 border rounded-md text-sm"
                    placeholder="Header-Name"
                  />
                  <input
                    type="text"
                    value={header.value}
                    onChange={(e) => updateHeader(index, 'value', e.target.value)}
                    className="flex-1 px-3 py-2 border rounded-md text-sm"
                    placeholder="Header Value"
                  />
                  <button
                    type="button"
                    onClick={() => removeHeader(index)}
                    className="px-3 py-2 text-sm text-destructive border border-destructive rounded hover:bg-destructive/10"
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          </div>

          {/* Retry Policy */}
          <div>
            <label className="block text-sm font-medium mb-2">Retry Policy</label>
            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="block text-xs text-muted-foreground mb-1">Max Retries</label>
                <input
                  type="number"
                  min="0"
                  max="10"
                  value={formData.retryPolicy.maxRetries}
                  onChange={(e) =>
                    setFormData({
                      ...formData,
                      retryPolicy: { ...formData.retryPolicy, maxRetries: parseInt(e.target.value) },
                    })
                  }
                  className="w-full px-3 py-2 border rounded-md text-sm"
                />
              </div>
              <div>
                <label className="block text-xs text-muted-foreground mb-1">Backoff Multiplier</label>
                <input
                  type="number"
                  min="1"
                  max="10"
                  step="0.1"
                  value={formData.retryPolicy.backoffMultiplier}
                  onChange={(e) =>
                    setFormData({
                      ...formData,
                      retryPolicy: { ...formData.retryPolicy, backoffMultiplier: parseFloat(e.target.value) },
                    })
                  }
                  className="w-full px-3 py-2 border rounded-md text-sm"
                />
              </div>
              <div>
                <label className="block text-xs text-muted-foreground mb-1">Initial Delay (ms)</label>
                <input
                  type="number"
                  min="100"
                  max="60000"
                  step="100"
                  value={formData.retryPolicy.initialDelayMs}
                  onChange={(e) =>
                    setFormData({
                      ...formData,
                      retryPolicy: { ...formData.retryPolicy, initialDelayMs: parseInt(e.target.value) },
                    })
                  }
                  className="w-full px-3 py-2 border rounded-md text-sm"
                />
              </div>
              <div>
                <label className="block text-xs text-muted-foreground mb-1">Max Delay (ms)</label>
                <input
                  type="number"
                  min="1000"
                  max="600000"
                  step="1000"
                  value={formData.retryPolicy.maxDelayMs}
                  onChange={(e) =>
                    setFormData({
                      ...formData,
                      retryPolicy: { ...formData.retryPolicy, maxDelayMs: parseInt(e.target.value) },
                    })
                  }
                  className="w-full px-3 py-2 border rounded-md text-sm"
                />
              </div>
            </div>
          </div>

          {/* Advanced Configuration */}
          <details className="mt-6">
            <summary className="cursor-pointer text-sm font-medium text-foreground hover:text-foreground">
              Advanced Configuration
            </summary>

            <div className="mt-4 space-y-6 pl-4 border-l-2 border-border">
              {/* Delivery Settings */}
              <div>
                <h4 className="text-sm font-medium text-foreground mb-2">Delivery Settings</h4>
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs text-muted-foreground mb-1">
                      Request Timeout (ms)
                    </label>
                    <input
                      type="number"
                      min={1000}
                      max={120000}
                      placeholder="30000"
                      value={formData.deliveryConfig?.timeoutMs ?? ''}
                      onChange={(e) =>
                        setFormData({
                          ...formData,
                          deliveryConfig: {
                            ...formData.deliveryConfig,
                            timeoutMs: e.target.value ? parseInt(e.target.value) : undefined,
                          },
                        })
                      }
                      className="w-full px-3 py-2 border rounded-md text-sm"
                    />
                    <p className="text-xs text-muted-foreground mt-1">Default: 30000ms</p>
                  </div>

                  <div>
                    <label className="block text-xs text-muted-foreground mb-1">
                      Max Response Body (bytes)
                    </label>
                    <input
                      type="number"
                      min={1000}
                      max={100000}
                      placeholder="10000"
                      value={formData.deliveryConfig?.maxResponseBodyBytes ?? ''}
                      onChange={(e) =>
                        setFormData({
                          ...formData,
                          deliveryConfig: {
                            ...formData.deliveryConfig,
                            maxResponseBodyBytes: e.target.value ? parseInt(e.target.value) : undefined,
                          },
                        })
                      }
                      className="w-full px-3 py-2 border rounded-md text-sm"
                    />
                    <p className="text-xs text-muted-foreground mt-1">Default: 10000 bytes</p>
                  </div>
                </div>
              </div>

              {/* Alert Settings */}
              <div>
                <h4 className="text-sm font-medium text-foreground mb-2">Alert Settings</h4>
                <div>
                  <label className="block text-xs text-muted-foreground mb-1">
                    Hysteresis Factor
                  </label>
                  <input
                    type="number"
                    min={0.5}
                    max={0.99}
                    step={0.01}
                    placeholder="0.9"
                    value={formData.alertConfig?.hysteresisFactor ?? ''}
                    onChange={(e) =>
                      setFormData({
                        ...formData,
                        alertConfig: {
                          ...formData.alertConfig,
                          hysteresisFactor: e.target.value ? parseFloat(e.target.value) : undefined,
                        },
                      })
                    }
                    className="w-full max-w-xs px-3 py-2 border rounded-md text-sm"
                  />
                  <p className="text-xs text-muted-foreground mt-1">
                    Recovery threshold = trigger threshold x factor. Default: 0.9 (10% margin)
                  </p>
                </div>
              </div>

              {/* Thresholds - only show relevant ones based on subscribed events */}
              {hasThresholdEvents(formData.events) && (
                <div>
                  <h4 className="text-sm font-medium text-foreground mb-2">Alert Thresholds</h4>
                  <p className="text-xs text-muted-foreground mb-3">
                    Override default thresholds for subscribed events. Leave blank for defaults.
                  </p>
                  <div className="grid grid-cols-2 gap-4">
                    {formData.events?.includes(WebhookEventTypeEnum.MEMORY_CRITICAL) && (
                      <div>
                        <label className="block text-xs text-muted-foreground mb-1">
                          Memory Critical (%)
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={100}
                          placeholder="90"
                          value={formData.thresholds?.memoryCriticalPercent ?? ''}
                          onChange={(e) => updateThreshold('memoryCriticalPercent', e.target.value)}
                          className="w-full px-3 py-2 border rounded-md text-sm"
                        />
                      </div>
                    )}

                    {formData.events?.includes(WebhookEventTypeEnum.CONNECTION_CRITICAL) && (
                      <div>
                        <label className="block text-xs text-muted-foreground mb-1">
                          Connection Critical (%)
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={100}
                          placeholder="90"
                          value={formData.thresholds?.connectionCriticalPercent ?? ''}
                          onChange={(e) => updateThreshold('connectionCriticalPercent', e.target.value)}
                          className="w-full px-3 py-2 border rounded-md text-sm"
                        />
                      </div>
                    )}

                    {formData.events?.includes(WebhookEventTypeEnum.COMPLIANCE_ALERT) && (
                      <div>
                        <label className="block text-xs text-muted-foreground mb-1">
                          Compliance Memory (%)
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={100}
                          placeholder="80"
                          value={formData.thresholds?.complianceMemoryPercent ?? ''}
                          onChange={(e) => updateThreshold('complianceMemoryPercent', e.target.value)}
                          className="w-full px-3 py-2 border rounded-md text-sm"
                        />
                      </div>
                    )}

                    {formData.events?.includes(WebhookEventTypeEnum.SLOWLOG_THRESHOLD) && (
                      <div>
                        <label className="block text-xs text-muted-foreground mb-1">
                          New slowlog entries in 5 minutes
                        </label>
                        <input
                          type="number"
                          min={1}
                          placeholder="100"
                          value={formData.thresholds?.slowlogCount ?? ''}
                          onChange={(e) => updateThreshold('slowlogCount', e.target.value)}
                          className="w-full px-3 py-2 border rounded-md text-sm"
                        />
                      </div>
                    )}

                    {formData.events?.includes(WebhookEventTypeEnum.REPLICATION_LAG) && (
                      <div>
                        <label className="block text-xs text-muted-foreground mb-1">
                          Replication Lag (seconds)
                        </label>
                        <input
                          type="number"
                          min={1}
                          placeholder="10"
                          value={formData.thresholds?.replicationLagSeconds ?? ''}
                          onChange={(e) => updateThreshold('replicationLagSeconds', e.target.value)}
                          className="w-full px-3 py-2 border rounded-md text-sm"
                        />
                      </div>
                    )}

                    {formData.events?.includes(WebhookEventTypeEnum.LATENCY_SPIKE) && (
                      <div>
                        <label className="block text-xs text-muted-foreground mb-1">
                          Latency Spike (ms)
                        </label>
                        <input
                          type="number"
                          min={0}
                          placeholder="0 (auto)"
                          value={formData.thresholds?.latencySpikeMs ?? ''}
                          onChange={(e) => updateThreshold('latencySpikeMs', e.target.value)}
                          className="w-full px-3 py-2 border rounded-md text-sm"
                        />
                        <p className="text-xs text-muted-foreground mt-1">0 = auto baseline</p>
                      </div>
                    )}

                    {formData.events?.includes(WebhookEventTypeEnum.CONNECTION_SPIKE) && (
                      <div>
                        <label className="block text-xs text-muted-foreground mb-1">
                          Connection Spike Count
                        </label>
                        <input
                          type="number"
                          min={0}
                          placeholder="0 (auto)"
                          value={formData.thresholds?.connectionSpikeCount ?? ''}
                          onChange={(e) => updateThreshold('connectionSpikeCount', e.target.value)}
                          className="w-full px-3 py-2 border rounded-md text-sm"
                        />
                        <p className="text-xs text-muted-foreground mt-1">0 = auto baseline</p>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </details>
        </div>

        {/* Actions */}
        <div className="flex items-center gap-3 mt-6 pt-6 border-t">
          <button
            type="submit"
            disabled={submitting || formData.events.length === 0}
            className="px-4 py-2 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 disabled:bg-muted disabled:text-muted-foreground disabled:cursor-not-allowed"
          >
            {submitting ? 'Saving...' : webhook ? 'Update Webhook' : 'Create Webhook'}
          </button>
          <button
            type="button"
            onClick={onCancel}
            disabled={submitting}
            className="px-4 py-2 border rounded-md hover:bg-muted disabled:opacity-50 disabled:cursor-not-allowed"
          >
            Cancel
          </button>
        </div>
      </Card>
    </form>
  );
}
