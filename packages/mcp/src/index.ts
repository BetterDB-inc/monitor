#!/usr/bin/env node

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { TTL_SECONDS_MAX, TTL_SECONDS_MIN } from './constants.js';
import {
  initTelemetry,
  trackToolCall,
  stopTelemetry,
  flushTelemetry,
  dropTelemetry,
  type TelemetryEvent,
} from './telemetry.js';
import type { MonitorTarget } from './monitor-target.js';
import { MonitorSession, isSameMonitor } from './session.js';
import { runPlacementTool, type PlacementApi } from './placement-actions.js';
import { httpErrorOf } from './http-error.js';
import {
  ApiHttpError,
  type ToolResult,
  instanceNotFoundResult,
  isLicenseError,
  licenseErrorResult,
  readToolDataResult,
  readToolErrorResult,
  unavailableResult,
} from './results.js';

const require = createRequire(import.meta.url);
const packageJson = require('../package.json') as { version: string };

// --- CLI arg parsing ---

const args = process.argv.slice(2);
const AUTOSTART = args.includes('--autostart');
const PERSIST = args.includes('--persist');
const STOP = args.includes('--stop');
const MONITOR_TOOLS = !args.includes('--no-monitor-tools');

function getArgValue(flag: string, fallback: string): string {
  const i = args.indexOf(flag);
  if (i !== -1 && args[i + 1] && !args[i + 1].startsWith('--')) {
    return args[i + 1];
  }
  return fallback;
}

const MONITOR_PORT = Number(getArgValue('--port', '3001'));
const MONITOR_STORAGE = getArgValue('--storage', 'sqlite') as 'sqlite' | 'memory';

if (!Number.isFinite(MONITOR_PORT) || MONITOR_PORT < 1 || MONITOR_PORT > 65535) {
  console.error(`Invalid --port value. Must be a number between 1 and 65535.`);
  process.exit(1);
}

if (MONITOR_STORAGE !== 'sqlite' && MONITOR_STORAGE !== 'memory') {
  console.error(`Invalid --storage value "${MONITOR_STORAGE}". Must be sqlite or memory.`);
  process.exit(1);
}

// --- --stop: kill a persisted monitor and exit ---

if (STOP) {
  const { stopMonitor } = await import('./autostart.js');
  const result = await stopMonitor();
  console.error(result.message);
  process.exit(0);
}

const API_PREFIXES = ['/api', ''];
const session = new MonitorSession(process.env);

function authHeaders(to: MonitorTarget, json: boolean): Record<string, string> {
  const headers: Record<string, string> = {};
  if (json) {
    headers['Content-Type'] = 'application/json';
  }
  if (to.token) {
    headers['Authorization'] = `Bearer ${to.token}`;
  }
  return headers;
}

async function rawFetch(
  to: MonitorTarget,
  prefix: string,
  path: string,
  timeoutMs: number,
): Promise<Response> {
  return fetch(`${to.url}${prefix}${path}`, {
    headers: authHeaders(to, true),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

function isJsonResponse(res: Response): boolean {
  const ct = res.headers.get('content-type') || '';
  return ct.includes('application/json');
}

const PREFIX_RETRY_MS = 10_000;
const prefixRetryAt = new WeakMap<MonitorTarget, number>();

async function detectPrefix(to: MonitorTarget, timeoutMs: number): Promise<string> {
  const retryAt = prefixRetryAt.get(to) ?? 0;
  if (retryAt > Date.now()) {
    const seconds = Math.ceil((retryAt - Date.now()) / 1000);
    throw new Error(`Cannot reach BetterDB at ${to.url}; retrying in ${seconds}s`);
  }
  for (const prefix of API_PREFIXES) {
    try {
      const res = await rawFetch(to, prefix, '/mcp/instances', timeoutMs);
      if (res.ok && isJsonResponse(res)) {
        to.prefix = prefix;
        return prefix;
      }
    } catch (err) {
      prefixRetryAt.set(to, Date.now() + PREFIX_RETRY_MS);
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`Cannot reach BetterDB at ${to.url}: ${reason}`);
    }
  }
  to.prefix = '/api';
  return '/api';
}

function sendTelemetry(to: MonitorTarget, events: TelemetryEvent[]): Promise<unknown> {
  return requestTo(to, 'POST', '/mcp/telemetry', { events }, 5_000);
}

const callTargets = new AsyncLocalStorage<MonitorTarget>();

async function apiRequest(method: string, path: string, body?: unknown): Promise<unknown> {
  return requestTo(callTargets.getStore() ?? session.target, method, path, body);
}

async function requestTo(
  to: MonitorTarget,
  method: string,
  path: string,
  body?: unknown,
  timeoutMs = 30_000,
): Promise<unknown> {
  const prefix = to.prefix ?? (await detectPrefix(to, timeoutMs));
  const res = await fetch(`${to.url}${prefix}${path}`, {
    method,
    headers: authHeaders(to, body !== undefined),
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (res.status === 402) {
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return {
      __licenseError: true,
      feature: data.feature ?? 'unknown',
      currentTier: data.currentTier ?? 'community',
      requiredTier: data.requiredTier ?? 'Pro or Enterprise',
      upgradeUrl: data.upgradeUrl ?? 'https://betterdb.com/pricing',
    };
  }

  if (!res.ok) {
    const { message, body: parsed } = httpErrorOf(res.status, await res.text().catch(() => ''));
    throw new ApiHttpError(message, res.status, parsed);
  }

  const text = await res.text();
  return text ? JSON.parse(text) : {};
}

async function apiFetch(path: string): Promise<unknown> {
  return apiRequest('GET', path);
}

async function unavailableOrNotFoundResult(
  instanceId: string,
  feature: string,
  requiresPro = true,
): Promise<ReturnType<typeof unavailableResult> | ReturnType<typeof instanceNotFoundResult>> {
  const { instances } = (await apiFetch('/mcp/instances')) as {
    instances: Array<{ id: string }>;
  };
  return instances.some((inst) => inst.id === instanceId)
    ? unavailableResult(feature, requiresPro)
    : instanceNotFoundResult(instanceId);
}

/** Shared body of the read-only tools: call the path and map 404 / 402 / API errors to tool results. */
async function runReadTool(
  path: string,
  featureLabel: string,
  requiresPro: boolean,
  method: 'GET' | 'POST' = 'GET',
): Promise<ToolResult> {
  let data: unknown;
  try {
    data = await apiRequest(method, path);
  } catch (err) {
    return readToolErrorResult(err, featureLabel, requiresPro);
  }
  return readToolDataResult(data);
}

const INSTANCE_ID_RE = /^[a-zA-Z0-9_-]+$/;

function resolveInstanceId(overrideId?: string): string {
  const id = overrideId || session.instanceId;
  if (!id) {
    throw new Error('No instance selected. Call list_instances then select_instance first.');
  }
  if (!INSTANCE_ID_RE.test(id)) {
    throw new Error(`Invalid instance ID: ${id}`);
  }
  return id;
}

async function withTelemetry(
  toolName: string,
  fn: () => Promise<ToolResult>,
  credit: 'call' | 'switched' = 'call',
): Promise<ToolResult> {
  const callTarget = session.target;
  const start = Date.now();
  let success = true;
  let error: string | undefined;
  try {
    const result = await callTargets.run(callTarget, fn);
    if (result.isError) {
      success = false;
      error = result.content[0]?.text?.slice(0, 200);
    }
    return result;
  } catch (err) {
    success = false;
    error = (err instanceof Error ? err.message : String(err)).slice(0, 200);
    throw err;
  } finally {
    const creditTarget = credit === 'switched' ? session.target : callTarget;
    trackToolCall(creditTarget, { toolName, success, durationMs: Date.now() - start, error });
  }
}

const server = new McpServer({
  name: 'betterdb',
  version: packageJson.version,
});

server.tool(
  'list_instances',
  'List all Valkey/Redis instances registered in BetterDB. Shows connection status and capabilities.',
  {},
  async () =>
    withTelemetry('list_instances', async () => {
      const selectedId = session.instanceId;
      const data = (await apiFetch('/mcp/instances')) as {
        instances: Array<{
          id: string;
          name: string;
          isDefault: boolean;
          isConnected: boolean;
          [key: string]: unknown;
        }>;
      };
      const lines = data.instances.map((inst) => {
        const active = inst.id === selectedId ? ' [ACTIVE]' : '';
        const status = inst.isConnected ? 'connected' : 'disconnected';
        return `${inst.id} - ${inst.name} (${status})${inst.isDefault ? ' [default]' : ''}${active}`;
      });
      return {
        content: [{ type: 'text' as const, text: lines.join('\n') || 'No instances found.' }],
      };
    }),
);

server.tool(
  'select_instance',
  'Select which instance subsequent tool calls operate on.',
  {
    instanceId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/, 'Invalid instance ID format')
      .describe('The instance ID to select'),
  },
  async ({ instanceId }) =>
    withTelemetry('select_instance', async () => {
      const data = (await apiFetch('/mcp/instances')) as {
        instances: Array<{ id: string; name: string }>;
      };
      const found = data.instances.find((inst) => inst.id === instanceId);
      if (!found) {
        return instanceNotFoundResult(instanceId);
      }
      if (session.target !== callTargets.getStore()) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'The monitor changed while selecting the instance. Call list_instances again.',
            },
          ],
          isError: true,
        };
      }
      session.instanceId = instanceId;
      return {
        content: [
          { type: 'text' as const, text: `Selected instance: ${found.name} (${instanceId})` },
        ],
      };
    }),
);

// --- Connection management tools ---

server.tool(
  'add_connection',
  'Add a new Valkey/Redis connection to BetterDB. Optionally set it as the active default.',
  {
    name: z.string().describe('Display name for the connection'),
    host: z.string().describe('Hostname or IP address'),
    port: z.number().int().min(1).max(65535).default(6379).describe('Port number'),
    username: z.string().optional().describe('ACL username (default: "default")'),
    password: z.string().optional().describe('Auth password'),
    setAsDefault: z.boolean().optional().describe('Set this connection as the active default'),
  },
  async (params) =>
    withTelemetry('add_connection', async () => {
      try {
        const data = (await apiRequest('POST', '/connections', params)) as { id: string };
        if (isLicenseError(data)) {
          return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
        }
        return {
          content: [
            { type: 'text' as const, text: `Added connection: ${params.name} (${data.id})` },
          ],
        };
      } catch (err) {
        return {
          content: [
            { type: 'text' as const, text: err instanceof Error ? err.message : String(err) },
          ],
          isError: true,
        };
      }
    }),
);

server.tool(
  'test_connection',
  'Test a Valkey/Redis connection without persisting it. Use before add_connection to validate credentials.',
  {
    name: z.string().describe('Display name for the connection'),
    host: z.string().describe('Hostname or IP address'),
    port: z.number().int().min(1).max(65535).default(6379).describe('Port number'),
    username: z.string().optional().describe('ACL username (default: "default")'),
    password: z.string().optional().describe('Auth password'),
  },
  async (params) =>
    withTelemetry('test_connection', async () => {
      try {
        const data = (await apiRequest('POST', '/connections/test', params)) as {
          success: boolean;
          capabilities?: unknown;
          error?: string;
        };
        if (isLicenseError(data)) {
          return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
        }
        if (!data.success) {
          return {
            content: [{ type: 'text' as const, text: data.error ?? 'Connection test failed' }],
            isError: true,
          };
        }
        return {
          content: [
            {
              type: 'text' as const,
              text: data.capabilities
                ? JSON.stringify(data.capabilities, null, 2)
                : 'Connection successful',
            },
          ],
        };
      } catch (err) {
        return {
          content: [
            { type: 'text' as const, text: err instanceof Error ? err.message : String(err) },
          ],
          isError: true,
        };
      }
    }),
);

server.tool(
  'remove_connection',
  'Remove a connection from BetterDB.',
  {
    instanceId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/, 'Invalid instance ID format')
      .describe('The instance ID to remove'),
  },
  async ({ instanceId }) =>
    withTelemetry('remove_connection', async () => {
      try {
        const data = await apiRequest('DELETE', `/connections/${encodeURIComponent(instanceId)}`);
        if (isLicenseError(data)) {
          return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
        }
        return {
          content: [{ type: 'text' as const, text: `Removed connection: ${instanceId}` }],
        };
      } catch (err) {
        return {
          content: [
            { type: 'text' as const, text: err instanceof Error ? err.message : String(err) },
          ],
          isError: true,
        };
      }
    }),
);

server.tool(
  'set_default_connection',
  'Set a connection as the active default for BetterDB.',
  {
    instanceId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/, 'Invalid instance ID format')
      .describe('The instance ID to set as default'),
  },
  async ({ instanceId }) =>
    withTelemetry('set_default_connection', async () => {
      try {
        const data = await apiRequest(
          'POST',
          `/connections/${encodeURIComponent(instanceId)}/default`,
        );
        if (isLicenseError(data)) {
          return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
        }
        return {
          content: [{ type: 'text' as const, text: `Set as default: ${instanceId}` }],
        };
      } catch (err) {
        return {
          content: [
            { type: 'text' as const, text: err instanceof Error ? err.message : String(err) },
          ],
          isError: true,
        };
      }
    }),
);

server.tool(
  'get_info',
  'Get INFO stats for the active instance. Contains all health data: memory, clients, replication, keyspace, stats (hit rate, ops/sec), and server info. Optionally filter to a section: server|clients|memory|stats|replication|keyspace.',
  {
    section: z
      .string()
      .optional()
      .describe('INFO section to filter (server, clients, memory, stats, replication, keyspace)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ section, instanceId }) =>
    withTelemetry('get_info', async () => {
      const id = resolveInstanceId(instanceId);
      const query = section ? `?section=${encodeURIComponent(section)}` : '';
      const data = (await apiFetch(`/mcp/instance/${id}/info${query}`)) as Record<string, unknown>;
      if (section && data[section] !== undefined) {
        return {
          content: [
            { type: 'text' as const, text: JSON.stringify({ [section]: data[section] }, null, 2) },
          ],
        };
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

server.tool(
  'get_slowlog',
  'Get the most recent slow commands from the slowlog.',
  {
    count: z.number().optional().describe('Number of entries to return (default 25)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ count, instanceId }) =>
    withTelemetry('get_slowlog', async () => {
      const id = resolveInstanceId(instanceId);
      const n = count ?? 25;
      const data = await apiFetch(`/mcp/instance/${id}/slowlog?count=${n}`);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

server.tool(
  'get_commandlog',
  'Get the most recent entries from COMMANDLOG (Valkey 8+ only, superset of slowlog).',
  {
    count: z.number().optional().describe('Number of entries to return (default 25)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ count, instanceId }) =>
    withTelemetry('get_commandlog', async () => {
      const id = resolveInstanceId(instanceId);
      const n = count ?? 25;
      const data = await apiFetch(`/mcp/instance/${id}/commandlog?count=${n}`);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

server.tool(
  'get_latency',
  'Get latency event history for the active instance.',
  { instanceId: z.string().optional().describe('Optional instance ID override') },
  async ({ instanceId }) =>
    withTelemetry('get_latency', async () => {
      const id = resolveInstanceId(instanceId);
      const data = await apiFetch(`/mcp/instance/${id}/latency`);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

server.tool(
  'get_memory',
  'Get memory diagnostics: MEMORY DOCTOR assessment and MEMORY STATS breakdown.',
  { instanceId: z.string().optional().describe('Optional instance ID override') },
  async ({ instanceId }) =>
    withTelemetry('get_memory', async () => {
      const id = resolveInstanceId(instanceId);
      const data = await apiFetch(`/mcp/instance/${id}/memory`);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

server.tool(
  'get_clients',
  'Get the active client list with connection details.',
  { instanceId: z.string().optional().describe('Optional instance ID override') },
  async ({ instanceId }) =>
    withTelemetry('get_clients', async () => {
      const id = resolveInstanceId(instanceId);
      const data = await apiFetch(`/mcp/instance/${id}/clients`);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

server.tool(
  'get_health',
  'Get a synthetic health summary for the active instance: keyspace hit rate, memory fragmentation ratio, connected clients, replication lag (replicas only), and keyspace size. Use this as the first call when investigating an instance — it surfaces the most actionable signals without requiring you to parse raw INFO output.',
  { instanceId: z.string().optional().describe('Optional instance ID override') },
  async ({ instanceId }) =>
    withTelemetry('get_health', async () => {
      const id = resolveInstanceId(instanceId);
      const data = await apiFetch(`/mcp/instance/${id}/health`);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

// --- Historical data tools ---

function buildQuery(params: Record<string, string | number | boolean | undefined>): string {
  const parts: string[] = [];
  for (const [key, val] of Object.entries(params)) {
    if (val !== undefined) parts.push(`${key}=${encodeURIComponent(String(val))}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

server.tool(
  'get_slowlog_patterns',
  'Get analyzed slowlog patterns from persisted storage. Groups slow commands by normalized pattern, showing frequency, average duration, and example commands. Survives slowlog buffer rotation — data goes back as far as BetterDB has been running.',
  {
    limit: z.number().optional().describe('Max entries to analyze'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ limit, instanceId }) =>
    withTelemetry('get_slowlog_patterns', async () => {
      const id = resolveInstanceId(instanceId);
      const qs = buildQuery({ limit });
      const data = await apiFetch(`/mcp/instance/${id}/history/slowlog-patterns${qs}`);
      if (isLicenseError(data)) {
        return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

server.tool(
  'get_commandlog_history',
  'Get persisted COMMANDLOG entries from storage (Valkey 8+ only). Supports time range filtering to investigate specific incidents. Returns empty with a note if COMMANDLOG is not supported on this instance.',
  {
    startTime: z.number().optional().describe('Start time (Unix timestamp ms)'),
    endTime: z.number().optional().describe('End time (Unix timestamp ms)'),
    command: z.string().optional().describe('Filter by command name'),
    minDuration: z.number().optional().describe('Min duration in microseconds'),
    limit: z.number().optional().describe('Max entries to return'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ startTime, endTime, command, minDuration, limit, instanceId }) =>
    withTelemetry('get_commandlog_history', async () => {
      const id = resolveInstanceId(instanceId);
      const qs = buildQuery({ startTime, endTime, command, minDuration, limit });
      const data = await apiFetch(`/mcp/instance/${id}/history/commandlog${qs}`);
      if (isLicenseError(data)) {
        return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

server.tool(
  'get_commandlog_patterns',
  'Get analyzed COMMANDLOG patterns from persisted storage (Valkey 8+ only). Like get_slowlog_patterns but includes large-request and large-reply patterns in addition to slow commands.',
  {
    startTime: z.number().optional().describe('Start time (Unix timestamp ms)'),
    endTime: z.number().optional().describe('End time (Unix timestamp ms)'),
    limit: z.number().optional().describe('Max entries to analyze'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ startTime, endTime, limit, instanceId }) =>
    withTelemetry('get_commandlog_patterns', async () => {
      const id = resolveInstanceId(instanceId);
      const qs = buildQuery({ startTime, endTime, limit });
      const data = await apiFetch(`/mcp/instance/${id}/history/commandlog-patterns${qs}`);
      if (isLicenseError(data)) {
        return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

server.tool(
  'get_anomalies',
  'Get anomaly detection events from persisted storage. BetterDB continuously runs Z-score analysis on memory, hit rate, CPU, and other metrics — this returns the detected anomalies. On a cluster an event that is about one node names it in `node` (`nodeId`, `address`, `role`, plus `shardId` and `availabilityZone` when known, and `collected`: false when no connection of the monitor points at that node, so its own metrics are not gathered; `connectionId` names the connection that collects it). Use to investigate what triggered an alert or correlate with an incident.',
  {
    limit: z.number().optional().describe('Max events to return'),
    metricType: z.string().optional().describe('Filter by metric type'),
    startTime: z.number().optional().describe('Start time (Unix timestamp ms)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ limit, metricType, startTime, instanceId }) =>
    withTelemetry('get_anomalies', async () => {
      const id = resolveInstanceId(instanceId);
      const qs = buildQuery({ limit, metricType, startTime });
      let data: unknown;
      try {
        data = await apiFetch(`/mcp/instance/${id}/history/anomalies${qs}`);
      } catch (err) {
        if (err instanceof ApiHttpError && err.status === 404) {
          return unavailableResult('Anomaly detection');
        }
        throw err;
      }
      if (isLicenseError(data)) {
        return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

server.tool(
  'get_retry_amplification',
  'Get the live retry-amplification detector state: whether its baseline is armed, whether a candidate or amplifying episode is open (load per client rising with latency, errors or churn while the client count stays flat), the last episode and its trigger, and the clients whose command rate or reconnects grew most. On a cluster or Sentinel group, `nodes` holds the same state for each other primary it reads. Use when an incident looks like a self-sustaining retry storm rather than real traffic growth.',
  {
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ instanceId }) =>
    withTelemetry('get_retry_amplification', async () => {
      const id = resolveInstanceId(instanceId);
      let data: unknown;
      try {
        data = await apiFetch(`/mcp/instance/${id}/anomalies/retry-amplification`);
      } catch (err) {
        if (err instanceof ApiHttpError && err.status === 404) {
          return unavailableOrNotFoundResult(id, 'Anomaly detection');
        }
        throw err;
      }
      if (isLicenseError(data)) {
        return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

server.tool(
  'get_hot_shards',
  'Get the hot shards open on a cluster right now: each shard that has carried at least twice the median CPU for a minute, with its load, top slots, hot keys when they can be read, and a rebalance suggestion unless the cluster runs in Observe (see `get_placement_status`): Observe leaves out every plan and every `covered_by_other_plan` or `conflicts_with_other_plan` verdict, so `rebalance` is then missing or a `no_plan` that says why moving slots will not help. Each hot shard names its primary in `node` (`nodeId`, `address`, `role`, plus `shardId` and `availabilityZone` when known, and `collected`: false when no connection of the monitor points at that node, so its own metrics are not gathered; `connectionId` names the connection that collects it). `rebalance.kind` is `plan` (slot ranges to move to named target shards, the projected load of every shard before and after, warnings such as a target short on memory or replicas, and in `commands` the command an operator can run for the move when `support` is `valkey_atomic` or `redis_atomic`) or `no_plan` with a `reason`: `key_level` (one or a few slots carry the load, so moving slots will not help), `cluster_hot` (the other shards together have no room), `too_many_targets` (there is room, but not within the 4 shards one suggestion may use), `covered_by_other_plan` (the plan for another hot shard, listed in `coveredBy`, already brings this one near the median: apply that plan first), `conflicts_with_other_plan` (no plan for this shard fits next to the plans for the hot shards listed in `conflictsWith`: apply those first), `no_target`, `source_excluded` (the placement policy excludes the hot shard), `policy_unreadable` (the excluded shards or slots of the stored policy cannot be read), `unhealthy_node`, `migration_running`, `settling` or `slots_scattered`. `advice.hashTags` names shared hash tags and crowded slots, because moving a slot does not split the keys in it: `tags` lists each top slot whose sampled keys share one hash tag (at least half of them and at least 2 keys), with its `slot`, `tag` and `share`, and `keyCountOutliers` lists the slots of the shard that hold at least `keyCountOutlierFactor` times the `medianKeyCount` of the cluster slots and at least 1000 keys (`medianKeyCount` is null until the key counts are measured). The tags are read without an LFU policy; `note` says why they could not be read. The suggestion is read-only: nothing is moved. An empty list means no hot shard event is open; it does not prove the cluster is balanced: a shard must stay hot for a minute first, and the per-slot load must be measured (`cluster-slot-stats-enabled yes` on every primary, on a connection that reaches each node). Use when a cluster looks unbalanced or a hot_shard anomaly is open.',
  {
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ instanceId }) =>
    withTelemetry('get_hot_shards', async () => {
      const id = resolveInstanceId(instanceId);
      let data: unknown;
      try {
        data = await apiFetch(`/mcp/instance/${id}/anomalies/hot-shards`);
      } catch (err) {
        if (err instanceof ApiHttpError && err.status === 404) {
          return unavailableOrNotFoundResult(id, 'Anomaly detection');
        }
        throw err;
      }
      if (isLicenseError(data)) {
        return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

server.tool(
  'get_placement_status',
  'Get the slot placement state of a cluster: `mode` is the stored placement mode (`observe` shows load only: `get_hot_shards` then leaves out every slot-move plan, its commands and the verdicts that point at the plan of another shard, and keeps only the verdicts that say why moving slots will not help; `recommend` also shows the suggested slot moves; `approve` also proposes a slot move for each shard whose trigger fires, for an admin to approve with `approve_placement_action`; `auto` starts that slot move itself, approved by the system, when every Auto rule allows it), `effectiveMode` is the mode in force once the support verdict is applied, and `selectableModes` lists the modes an admin can pick now. `support.issues` lists every reason the cluster cannot take slot moves, in order, each with a `reason` (`not_connected`, `not_cluster`, `provider_managed` with `provider`, `per_node_connections`, `slot_stats_off`, `not_dialed`, `server_version`, `copy_only`, `command_unavailable`, `module_unsupported` when a loaded module does not declare atomic slot migration support, when `INFO modules` could not be read on a primary that owns slots, or when a slot move was refused naming a module and that refusal is still kept (a failed read or a kept refusal does not mean a blocking module is known to be loaded now). This check runs only after the server check passes, including for `copy_only`, so a `server_version` or `copy_only` reason leaves it out. A primary that owns no slots and whose modules could not be read is left out as a move target, an approval does not send a move there, and it does not add this reason, `acl`, `flag_off`, `memory_storage`, `no_sign_in`, `tier` when Auto needs an Enterprise licence, `auto_flag_off` when BETTERDB_PLACEMENT_AUTO is not `true`, `host_changed` when Auto was turned on for another host or port than this monitor connects to, so this monitor runs the cluster as Approve), a `detail` in words, and `unread: true` when the reason comes from a read that failed and may pass on its own; `support.modes` says per mode whether it is available and which reason blocks it. `balance` has the CPU per second of each shard, its `ratio` to the median shard, and `overTrigger` when it is at or over `triggerRatio` (2 by default), with `resolveRatio` (1.25 by default) as the line a move aims under. Each shard also has `sustainRatio` (its sustained load, averaged over about a third of `sustainMinutes`, to the median), `baselineRatio` (its 6-hour baseline to the median), `trigger` (`over` once the sustained load stayed over the trigger, or over `maxCpuShare`, for 90% of the last `sustainMinutes`; `under`; or `short_history` while less than 80% of that time is measured, after a primary restart or a change to the trigger settings, and once polls stop) and `warmUntil` for a shard that is warming up, null when the end is not known, and `autoWarmUntil`, the time before which Auto does not act on the shard: a whole `sustainMinutes` of samples must have been measured since the trigger started tracking it after its last reset (a primary restart, slot counters going back, or a change to the trigger settings), not counting samples taken while slots settle, and at least 80% of the last window must be measured as for `warmUntil`; it is null once a sample has recorded that much measured time, it moves on while a sample has not yet, and it is also null when it is not known, so a null `autoWarmUntil` does not mean ready while `trigger` is `short_history`; in Approve mode a firing trigger proposes a slot move (see `list_placement_actions`), in Auto it starts one when the source and every target are warm (`trigger` is not `short_history` and `autoWarmUntil` is null) and the `gate` with the Auto rules (also `coverage`, `outside_window`, `quarantined` and `stale_clients`, and half the hourly budget) allows it, in the other modes it moves no slots. It is null until the per-slot load has been sampled, and nothing is flagged while slots settle. `settings` is the placement policy of the cluster and `policyVersion` its saved version (0 until one is saved), and `pausedAt` when slot moves were paused, by an admin or by Auto itself when it found a slot migration that is not ours (null when they are not paused); `triggerRatio` sets `overTrigger` on the card, resolve ratio, the node CPU limit and the excluded shards and slots shape the suggested moves now, sustain minutes and the CPU share limit shape the trigger, `maxMigrationsPerHour`, `maxBytesPerHour`, `abortLatencyMs` and `maintenanceWindows` feed the `gate` safety checks, each step of a run also checks `slotCooldownDays` and `noReturnDays`, a finished move is verified over `verifyMinutes` with `verifyTolerance` and rolled back when it made the load worse while `autoRollback` is on, and `maxNetworkShare` is only checked and stored. `policyInvalid` is null, or lists in `problems` the stored fields that did not validate and now read as their defaults; when `exclusionsReadable` is false the excluded shards and slots could not be read, so no slot moves are suggested until an admin saves the policy again; an invalid policy also holds every slot move back with an `unknown` blocker. `recommendations` lists each slot-move plan held now, with its `sourceShardId`, `targetShardIds` and `gate`: `allowed`, the `blockers` that hold the move back (each with `kind`, `scope`, `nodeId` and `detail`) and the `warnings`, and `execution`: `available` false with `blockedBy` when the plan cannot run from the monitor at all (`flag_off`, `plan_outdated`, `server_refused`, `unsupported_server` and the like); while `effectiveMode` is `auto` the plan is first cut to the part that fits in half of the hourly budget, as Auto would run it, `targetShardIds` and the `gate` are those of that part, the `gate` is checked with the Auto rules; when no part that helps fits, `targetShardIds` stay those of the whole plan and the `gate` gets a `budget` blocker, so Auto runs none of those targets; and `autoHold` says why Auto did not start the plan on its last pass: a `reason` (`busy`, `warming` with the time `until`, `unavailable` also when a fresh read of the cluster just before the start no longer matches the plan, `no_room`, `churn`, `gate`, `stopped` for 30 minutes after an Auto move of that shard ended `aborted`, `failed` or `expired`), a `detail` in words and the time `at`, null outside Auto and when Auto held nothing back; it is empty in Observe. `connectionId` is the connection that owns the mode: a node registered under a cluster answers with its seed, and `connectionName` is its name, the one an admin types to turn on Auto. `autoOptIn` is null unless an admin turned on Auto: then it has the `userId`, `email` (null for a member), `at`, the `policyVersion` at that time, and the `host` and `port` of the cluster. `autoDrop` is null, or why the monitor last dropped Auto to Approve: a `reason` (`unsupported`, `circuit_breaker`, `policy_loosened`), a `detail` in words and the time `at`; it stays until an admin picks a mode again. This tool never moves slots, but a read can drop Auto to Approve when it finds a reason above, and then sends `placement.mode.changed`. Use to tell why no rebalance is suggested or offered, or how even the load is across shards.',
  {
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ instanceId }) =>
    withTelemetry('get_placement_status', async () => {
      const id = resolveInstanceId(instanceId);
      let data: unknown;
      try {
        data = await apiFetch(`/mcp/instance/${id}/placement`);
      } catch (err) {
        if (err instanceof ApiHttpError && err.status === 404) {
          return unavailableOrNotFoundResult(id, 'Anomaly detection');
        }
        throw err;
      }
      if (isLicenseError(data)) {
        return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

const placementApi: PlacementApi = {
  request: apiRequest,
  unavailable: (instanceId) => unavailableOrNotFoundResult(instanceId, 'Slot placement'),
};

const rangesSchema = z
  .array(z.tuple([z.number().int().min(0).max(16383), z.number().int().min(0).max(16383)]))
  .min(1);

server.tool(
  'list_placement_actions',
  'List the slot-move actions of a cluster, newest first: each with its `id`, `state` (`proposed` waits for an admin to approve it in Approve mode and expires 30 minutes after `createdAt` or once the plan changes; then `approved`, `running`, `verifying`, `succeeded`, `rejected`, `expired`, `aborted`, `failed` and the like), `plan` (the slot `moves`, each with `targetShardId` and `ranges`, the `projection` of the load of every shard before and after, and the `warnings`), `settingsSnapshot` (the placement policy it was made under), `approvedBy` (who approved it and from where: `source` is `ui`, `mcp` or `system`; `email` is null unless you are an admin), `loadProjected`, `message`, and on a `proposed` action `gate` (the safety checks an approval would meet now: `allowed`, `blockers` and `warnings`; the approval runs them again). Filter with `state` (one or more states), `from` and `to` (Unix ms on `createdAt`), and page with `limit` and the `nextCursor` of the last page. Read-only. Use to find a proposal to approve, or to see what slot moves ran on a cluster.',
  {
    state: z
      .array(z.string())
      .optional()
      .describe('Only actions in these states, e.g. ["proposed"]'),
    from: z.number().int().min(0).optional().describe('Created at or after (Unix ms)'),
    to: z.number().int().min(0).optional().describe('Created at or before (Unix ms)'),
    cursor: z.string().optional().describe('`nextCursor` of the last page'),
    limit: z.number().int().min(1).optional().describe('Actions per page'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ instanceId, ...filters }) =>
    withTelemetry('list_placement_actions', () =>
      runPlacementTool(placementApi, {
        tool: 'list_placement_actions',
        instanceId: resolveInstanceId(instanceId),
        ...filters,
      }),
    ),
);

server.tool(
  'approve_placement_action',
  "Approve a proposed slot move on a cluster in Approve mode, and start it. Pass `moves` exactly as the proposal shows them in `plan.moves` (each `targetShardId` with its `ranges`): if the plan changed since you read it, nothing moves and you get `plan_changed`, so read it again with `list_placement_actions`. A proposal older than 30 minutes is not approved: it is marked `expired` and you get `not_proposed`. The safety gate runs again before anything moves; a blocked move lists its blockers (outside the maintenance window, a node unhealthy, the hourly budget spent, slot moves paused and the like) and nothing moves. Approving needs an admin token when sign-in is on, and it is recorded with your token's user and `source: mcp`. This moves data between shards: confirm with the user before you call it.",
  {
    action_id: z.string().min(1).describe('The `id` of the proposed action'),
    moves: z
      .array(z.object({ targetShardId: z.string().min(1), ranges: rangesSchema }))
      .min(1)
      .describe('The moves of the proposal, exactly as `plan.moves` lists them'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ action_id, moves, instanceId }) =>
    withTelemetry('approve_placement_action', () =>
      runPlacementTool(placementApi, {
        tool: 'approve_placement_action',
        instanceId: resolveInstanceId(instanceId),
        actionId: action_id,
        moves,
      }),
    ),
);

server.tool(
  'reject_placement_action',
  "Reject a proposed slot move. Nothing moves, and for 30 minutes no plan is proposed that sends any of its slots to the same target. Needs an admin token when sign-in is on, and it is recorded with your token's user.",
  {
    action_id: z.string().min(1).describe('The `id` of the proposed action'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ action_id, instanceId }) =>
    withTelemetry('reject_placement_action', () =>
      runPlacementTool(placementApi, {
        tool: 'reject_placement_action',
        instanceId: resolveInstanceId(instanceId),
        actionId: action_id,
      }),
    ),
);

server.tool(
  'cancel_placement_action',
  'Cancel the slot migrations of a running placement action. Slots already moved stay where they are; the migration that is running stops and the steps not started are dropped. Needs an admin token when sign-in is on.',
  {
    action_id: z.string().min(1).describe('The `id` of the running action'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ action_id, instanceId }) =>
    withTelemetry('cancel_placement_action', () =>
      runPlacementTool(placementApi, {
        tool: 'cancel_placement_action',
        instanceId: resolveInstanceId(instanceId),
        actionId: action_id,
      }),
    ),
);

server.tool(
  'rollback_placement_action',
  'Move the slots of a finished placement action back to the shard they came from. Allowed for an action that `succeeded`, was `ineffective`, or whose rollback ended `rollback_failed` or `rollback_blocked`, within 24 hours of its end, also again after such a rollback, while each slot it moved is still on its target or already back on its source; only the slots still on their targets move back. It answers why not and moves nothing when another shard now owns one of those slots or every slot is back already. The rollback is a new action of kind `rollback` that runs through the same safety checks and is followed like any other; its source shard is held from automatic moves for 24 hours. It answers blocked and stores nothing while another open action holds a node of the move; when another monitor takes such a node at the same moment, the rollback is stored and ends `rollback_blocked`. Needs an admin token when sign-in is on.',
  {
    action_id: z.string().min(1).describe('The `id` of the finished action to roll back'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ action_id, instanceId }) =>
    withTelemetry('rollback_placement_action', () =>
      runPlacementTool(placementApi, {
        tool: 'rollback_placement_action',
        instanceId: resolveInstanceId(instanceId),
        actionId: action_id,
      }),
    ),
);

server.tool(
  'get_topology_disagreements',
  'Get where the nodes of a cluster disagree about the cluster, summarised for large clusters. `disagreements` has one line per disagreement with the number of views on each side, for example "Slots 0-5460: owned by A in 9 views, by B in 3 views" or "node X: fail? in 2 views, ok in 9 views" (a round asks at most 12 nodes, so the counts never go above 12, whatever the size of the cluster): `kind` is `slot_owner`, `config_epoch`, `failure_flags` or `membership`, `positions` lists each side with its `count` and the nodes that hold it, `subjects` the nodes it is about, `confirmed` and `eventId` tell whether an anomaly event is open for it (`eventType` says which: `topology_divergence`, or `partial_membership` for a line about a node that has only partly joined), `resolvedByHand` is true when its event was resolved by hand and it has not been raised again (it then has no `eventId`), and `text` is the same line in words. Lines that differ only in the node they are about are merged into one. A line with `stale: true` was not seen in the last round because the nodes that hold one of its sides did not answer: it has no `positions` and no counts and `lastSeenAt` says when it was last seen. A stale line whose event is still open keeps `confirmed: true` and its `eventId`; one without an open event was neither confirmed nor cleared. `open` is true for every line of the last round and for a stale line with an open event; read `open` to tell what is in dispute now. On a merged line `count` is the views per node, and a side lists every node that holds it for at least one node of the line, with their number in `observerCount`. `shards` lists the disputed shards, those an open line touches, with their `disagreementIds` (lines that are not open are in `staleDisagreementIds`), and `shardTotals` counts all of them by state (`disputed`, `undisputed`, `notCompared`); pass `shards: "all"` for one line per shard, which is large on a big cluster. Node lists are capped at 25, the counts are exact. The counts are over the views that answered in the last round, not over every node: read `coverage` (`nodes` in the cluster, `asked`, `answered`, `complete`, `unanswered`) before concluding anything. An empty `disagreements` list means only that the views that answered agree with each other, not that the nodes that did not answer or were not asked do; it covers the whole cluster only when `complete` is true. `status` is `not_sampled` before the first round or on a cluster that is not sampled, and `insufficient_views` when fewer than two nodes answered. `fullCheck` is the last check that set out to ask every node once, which a user starts from the Cluster page: `state` is `none`, `running` (`asked` of `total` nodes so far) or `done`, and when done `summary` has the same shape as above with counts over every node that answered ("497 vs 3"). A check that is `done` may still have asked fewer than `total` nodes, when it ran out of time, or have nodes that did not answer: read `summary.coverage.complete` here too. Its lines have `tracked: false` and no `since` or `rounds`: it is a one-off snapshot taken at `finishedAt`, kept for 10 minutes, so prefer it over the sampled counts only while it is recent (`now` is the clock of the server to measure `finishedAt` against). `lastFailure` is set when the last check broke before it finished; `summary` is then from the check before it. This tool cannot start a full check. Read-only. Use when a cluster looks split, a topology_divergence or partial_membership anomaly is open, or to check which nodes see a node as failing.',
  {
    instanceId: z.string().optional().describe('Optional instance ID override'),
    shards: z
      .enum(['disputed', 'all'])
      .optional()
      .describe('Which shard lines to return: `disputed` (default) or `all`'),
  },
  async ({ instanceId, shards }) =>
    withTelemetry('get_topology_disagreements', async () => {
      const id = resolveInstanceId(instanceId);
      const query = shards === 'all' ? '?shards=all' : '';
      let data: unknown;
      try {
        data = await apiFetch(`/mcp/instance/${id}/anomalies/topology-disagreements${query}`);
      } catch (err) {
        if (err instanceof ApiHttpError && err.status === 404) {
          return unavailableOrNotFoundResult(id, 'Anomaly detection');
        }
        throw err;
      }
      if (isLicenseError(data)) {
        return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
      }
      const text = shards === 'all' ? JSON.stringify(data) : JSON.stringify(data, null, 2);
      return {
        content: [{ type: 'text' as const, text }],
      };
    }),
);

server.tool(
  'get_topology_divergence',
  'Get the last round of cluster view sampling in detail. `observers` are the nodes asked in the round and `unanswered` those of them that gave no view; a round asks only a sample of the nodes, and a node that was not asked is not in the report at all. `divergences` has each open disagreement between the views, with the two `sides` of nodes (the smaller side first) and its `disagreements`: `kind` is `slot_owner`, `failure_flags`, `membership` or `config_epoch`, `subject` the nodes it is about, `slots` the slot ranges when it is about slots, `positions` each `value` seen with the `observers` that hold it, and how many `rounds` and `since` when (ms). `partialMembership` lists nodes that only part of the cluster knows about: `node`, who knows it (`knownBy`), who does not (`notKnownBy`, each with a `status`), `ownViewMissing`, its own `disagreements`, and when there is one the `command` an operator can run on the `runOn` nodes. Disagreements explained by such a finding are listed under it and not in `divergences`, so read both lists. `confirmed` and `eventId` tell whether an anomaly event is open; an unconfirmed entry is still being counted. `seen: false` marks a finding whose event is open but that the last round no longer found. Node lists are capped at 25 and other lists at 50 entries; `totals` has the full counts of `observers`, `unanswered`, `divergences` and `partialMembership`, and a list that was cut inside an entry has its full length in a `<name>Count` field beside it. `status` is `not_sampled` before the first round or on a cluster that is not sampled, and `insufficient_views` when fewer than two nodes answered. `ok` means only that the views that answered were compared, not that the whole cluster agrees. Read-only. Use with get_topology_disagreements (the per-shard summary) when a cluster looks split or a topology_divergence or partial_membership anomaly is open.',
  {
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ instanceId }) =>
    withTelemetry('get_topology_divergence', async () => {
      const id = resolveInstanceId(instanceId);
      let data: unknown;
      try {
        data = await apiFetch(`/mcp/instance/${id}/anomalies/topology-divergence`);
      } catch (err) {
        if (err instanceof ApiHttpError && err.status === 404) {
          return unavailableOrNotFoundResult(id, 'Anomaly detection');
        }
        throw err;
      }
      if (isLicenseError(data)) {
        return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

server.tool(
  'get_rebalance_runs',
  'Get the slot rebalances of the cluster an instance belongs to, newest first: the ones still running, the ones that ended in the last hour, and the ones whose rollback is open or ended in the last hour (so a move rolled back by hand long after it ended is listed too). Runs are stored as placement actions, so they are still listed after a monitor restart and from every monitor that shares the storage (with in-memory storage they are gone after a restart). Each run has `actionId`, the id of its placement action: pass it to `cancel_placement_action` (while it runs) or `rollback_placement_action` (once it ended), and find the full action with `list_placement_actions`. It also has the hot shard it moves slots off (`sourceShardId`, `sourceAddr`), its `state`, `startedAt` and `endedAt` (ms), who started it (`startedBy.userId`, null when no named person approved it; the email is not shared here and is always null) and its `jobs`, one per target shard in the order they are sent, each with slot `ranges` and `state` (planned, starting, running, succeeded, failed, cancelled, unknown), plus `jobName`, `phase` and `message` when known. `state` is running (any move planned, starting or running), rolling_back (its latest rollback is still open, started automatically or by an admin), succeeded, failed, cancelled or unknown; once a rollback ends, `state` follows how it ended. `rollback` is how the latest rollback stands: running, done, failed or blocked (absent when the run was never rolled back); for failed or blocked, `list_placement_actions` says why and whether `rollback_placement_action` can try again. `projectedRatio` is the load the hot shard was expected to have after the move, as a multiple of the cluster median; once measured, `outcome.actualRatio` is the load it really had, to compare with `outcome.projectedRatio`. `verdict` is how the move was judged once verified: pass, ineffective (it did not help as projected), inconclusive (with `outcomeUnavailable: true` and the reason in `verdictReason`: no_samples, node_unlisted or cluster_moved) or worse (no ratios; `rollbackRequested: true` once a rollback of it was requested). `outcomeUnavailable` is true when the load after the move could not be measured. The states are the ones the monitor last followed: this tool reads nothing from the cluster, advances no run, settles no rollback and writes nothing. An empty list does not prove that no slots were moved: moves started outside BetterDB (for example with valkey-cli) are not listed (use get_slot_migrations for what is moving now). Read-only: this tool does not start, cancel or roll back a run; approve_placement_action, cancel_placement_action and rollback_placement_action do. Use after a hot_shard anomaly to see whether someone already acted on it and whether it worked.',
  {
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ instanceId }) =>
    withTelemetry('get_rebalance_runs', async () => {
      const id = resolveInstanceId(instanceId);
      let data: unknown;
      try {
        data = await apiFetch(`/mcp/instance/${id}/anomalies/slot-rebalance`);
      } catch (err) {
        if (err instanceof ApiHttpError && err.status === 404) {
          return unavailableOrNotFoundResult(id, 'Anomaly detection');
        }
        throw err;
      }
      if (isLicenseError(data)) {
        return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

server.tool(
  'get_actions_inbox',
  'List the Actions inbox of the cluster an instance belongs to: every change BetterDB proposes, is running or made, from every pipeline. Open items come oldest first, ended ones newest first (at most 500 of each source). `source` is `action` (a native action), `placement` (a slot move; see `list_placement_actions`), `cache_proposal` or `scale_recommendation`. Each item has `sourceId`, `kind`, `kindLabel`, `title`, `reason`, `state`, `open`, `createdAt` and `expiresAt` (ms, null when it does not expire). For `source: action`, `sourceId` is the id to pass to `get_action`, `decidable` is true while the action is `proposed` (an admin can reject it, or approve it if its safety gate allows; it is always false for the other sources, which are decided elsewhere), and `action` is the whole action, with its `commands`, `result` per node, `startedBy` (`approval` or `auto`), `message` and `approvedBy` (`email` is null unless you are an admin); its `gate` is always null here, so use `get_action` to see what holds it. `action` is null for the other sources. `openCount` counts the open items of every kind, whatever the filters. Read-only: approving, rejecting and reverting native actions is done in the web app. Use to see what BetterDB wants to fix, what it is running, and what it already changed.',
  {
    open: z
      .boolean()
      .optional()
      .describe('true (default): open items (waiting or running); false: ended ones'),
    kind: z
      .array(z.string())
      .optional()
      .describe(
        'Only these kinds: migration_cancel, config_set, node_forget, config_tune, slot_state_reset, primary_demote, bgsave_retry, operator_config, slot_move, cache_threshold_adjust, cache_tool_ttl_adjust, cache_invalidate, scale_in, scale_out',
      ),
    cursor: z
      .string()
      .optional()
      .describe('`nextCursor` of the last page, with the same `open` and `kind`'),
    limit: z.number().int().min(1).max(200).optional().describe('Items per page (default 50)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ open, kind, cursor, limit, instanceId }) =>
    withTelemetry('get_actions_inbox', async () => {
      const id = resolveInstanceId(instanceId);
      const qs = buildQuery({ open, kind: kind?.join(',') || undefined, cursor, limit });
      return runReadTool(`/mcp/instance/${id}/actions/inbox${qs}`, 'Actions', true);
    }),
);

server.tool(
  'get_action',
  "Get one native action (`source: action` in `get_actions_inbox`): its `kind`, `title`, `reason`, `nodeIds`, `commands`, `state` (`proposed`, `approved`, `running`, `succeeded`, `failed`, `rejected`, `expired` or `blocked`), `result` (each node's `status`: `done`, `skipped`, `failed`, `not_sent` or `maybe_sent`, with the value `before` and `after` where the kind has one, and whether the change was `verified`), `startedBy` (`approval` or `auto`), `approvedBy` (`email` is null unless you are an admin), `message`, `revertOf` and `revertedBy` (the ids that link a change and its revert), and `revertible` (whether an admin can ask to revert it now). While it is `proposed` or `approved`, `gate` is the safety check run now: `allowed`, the `blockers` that hold it, each with a `kind` (`mode`, `unsupported`, `stale`, `node_locked`, `placement_open`, `unhealthy_node`, `cluster_state`, `other_jobs` or `unknown`) and a `detail` in words, the `warnings`, and `checkedAt`; it reads the cluster, is reused for up to 10 seconds, and runs again on approval. In any other state `gate` is null. Read-only. Use to see why a proposed fix has not run, or what a change did on each node.",
  {
    action_id: z
      .string()
      .startsWith('act:', 'Pass the `sourceId` of an inbox item with `source: action` ("act:...")')
      .describe('The `sourceId` of the inbox item, "act:..." (not its `id`, "action:act:...")'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ action_id, instanceId }) =>
    withTelemetry('get_action', async () => {
      const id = resolveInstanceId(instanceId);
      return runReadTool(
        `/mcp/instance/${id}/actions/${encodeURIComponent(action_id)}`,
        'Actions',
        true,
      );
    }),
);

server.tool(
  'get_action_kinds',
  'Get every kind of action on the cluster an instance belongs to, and how far BetterDB may go with each: `mode` is the stored mode (`observe`, `recommend`, `approve` or `auto`), `effectiveMode` the one in force once support is applied, `selectableModes` the modes an admin can pick now, and `modeCeiling` the highest mode the kind can ever run in. `support` has `maxMode` and `issues`, each a `reason` and a `detail` in words for what limits the kind here. `autoOptIn` is who turned on Auto, when, and for which `host` and `port` (`email` is null unless you are an admin), `autoDrop` why the monitor last set Auto back to Approve (`circuit_breaker` or `unsupported`, until an admin picks a mode), and `autoPaceHold` why Auto starts no action on the cluster now; each is null when it does not apply. `backedBy` is `actions` for the native kinds and `placement` for `slot_move`, whose `autoOptIn`, `autoDrop` and `autoPaceHold` are always null here: use `get_placement_status` for those. Read-only. Use to tell whether BetterDB will fix a problem by itself, needs an approval, or only reports it.',
  {
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ instanceId }) =>
    withTelemetry('get_action_kinds', async () => {
      const id = resolveInstanceId(instanceId);
      return runReadTool(`/mcp/instance/${id}/actions/kinds`, 'Actions', true);
    }),
);

server.tool(
  'get_client_activity',
  'Get time-bucketed client activity from persisted snapshots. Shows connection counts, command distribution, and buffer usage over time. Use startTime/endTime to focus on a specific incident window.',
  {
    startTime: z.number().optional().describe('Start time (Unix timestamp ms)'),
    endTime: z.number().optional().describe('End time (Unix timestamp ms)'),
    bucketSizeMinutes: z.number().optional().describe('Bucket size in minutes (default 5)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ startTime, endTime, bucketSizeMinutes, instanceId }) =>
    withTelemetry('get_client_activity', async () => {
      const id = resolveInstanceId(instanceId);
      const qs = buildQuery({ startTime, endTime, bucketSizeMinutes });
      const data = await apiFetch(`/mcp/instance/${id}/history/client-activity${qs}`);
      if (isLicenseError(data)) {
        return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

// --- Hot keys ---

server.tool(
  'get_hot_keys',
  'Get hot key tracking data from persisted storage. BetterDB periodically scans keys using LFU frequency scores (when maxmemory-policy is an LFU variant) or OBJECT IDLETIME / COMMANDLOG-derived frequency. Each snapshot captures the top keys ranked by access frequency. Use this to find cache-busting keys, uneven access patterns, or keys that dominate throughput. The signalType field in each entry indicates which detection mode was active (lfu or idletime).',
  {
    startTime: z.number().optional().describe('Start time (Unix timestamp ms)'),
    endTime: z.number().optional().describe('End time (Unix timestamp ms)'),
    limit: z.number().optional().describe('Max entries to return (default 50, max 200)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ startTime, endTime, limit, instanceId }) =>
    withTelemetry('get_hot_keys', async () => {
      const id = resolveInstanceId(instanceId);
      const qs = buildQuery({ startTime, endTime, limit });
      const data = await apiFetch(`/mcp/instance/${id}/hot-keys${qs}`);
      if (isLicenseError(data)) {
        return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

// --- Cluster tools ---

server.tool(
  'get_cluster_nodes',
  'Discover all nodes in the Valkey cluster — role (master/replica), address, state, and slot ranges. Each node has a state: failed when its peers agreed it is down (the fail flag), suspect when they only suspect it (fail?, PFAIL) or it is not a full member yet (handshake, noaddr), and healthy otherwise. The healthy boolean is deprecated: it is true only when state is healthy, use state instead. On Valkey 9.1+ each node also carries shardId, and availabilityZone when the node has one configured. On older versions availabilityZone comes from the zone map set on the connection, if any. `collected` is true when a connection of the monitor points at the node (its address or announced hostname) and is not known to read another node there, or the node is the one this instance reads; `connectionId` then names that connection. A node that is not collected has no connection of its own: its slow log, client list and stored metrics are not gathered. Cluster-wide checks can still raise events about it. Returns an error message if this instance is not running in cluster mode.',
  { instanceId: z.string().optional().describe('Optional instance ID override') },
  async ({ instanceId }) =>
    withTelemetry('get_cluster_nodes', async () => {
      const id = resolveInstanceId(instanceId);
      const data = await apiFetch(`/mcp/instance/${id}/cluster/nodes`);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

server.tool(
  'get_cluster_node_stats',
  'Get per-node performance stats: memory usage, ops/sec, connected clients, replication offset, and CPU. Use this to identify hot nodes, lagging replicas, or uneven load distribution.',
  { instanceId: z.string().optional().describe('Optional instance ID override') },
  async ({ instanceId }) =>
    withTelemetry('get_cluster_node_stats', async () => {
      const id = resolveInstanceId(instanceId);
      const data = await apiFetch(`/mcp/instance/${id}/cluster/node-stats`);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

server.tool(
  'get_cluster_slowlog',
  'Get the aggregated slowlog across ALL nodes in the cluster. This is the primary tool for finding slow commands in cluster mode — per-node slowlogs are incomplete. Returns an error message if not in cluster mode.',
  {
    limit: z.number().optional().describe('Max entries to return (default 100)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ limit, instanceId }) =>
    withTelemetry('get_cluster_slowlog', async () => {
      const id = resolveInstanceId(instanceId);
      const qs = buildQuery({ limit });
      const data = await apiFetch(`/mcp/instance/${id}/cluster/slowlog${qs}`);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

server.tool(
  'get_slot_migrations',
  'Get the slot migrations in progress on a cluster right now, asked of every primary. Returns `{ complete, migrations }`: one entry per slot for a legacy MIGRATING / IMPORTING move, or one per atomic migration job (Valkey 9+ and Redis 8.4+), each with `slot` (the first slot of a job, -1 when unknown), the source and target node ids and addresses, and `state` (`migrating` or `importing`). A job also has `jobName`, `slotRange` and `phase`; Valkey adds `lastUpdateAt` (ms) and `remainingReplBytes`, Redis adds `retries` and `lastError`. `complete` is false when some primaries could not be read or are flagged as failed, or the cluster could not be discovered: an empty `migrations` list then does NOT prove that nothing is moving. On Redis 8.4+, atomic tasks are seen only when the monitoring user may run CLUSTER MIGRATION. Finished and failed Valkey jobs are not listed; a Valkey job that failed, or a migration that is stuck, is raised as a slot_migration_stuck anomaly (see get_anomalies). Returns an error message if this instance is not running in cluster mode. Read-only. Use when a hot shard, a latency rise or error replies might be caused by slots being moved, or to check that a rebalance has finished moving.',
  { instanceId: z.string().optional().describe('Optional instance ID override') },
  async ({ instanceId }) =>
    withTelemetry('get_slot_migrations', async () => {
      const id = resolveInstanceId(instanceId);
      let data: unknown;
      try {
        data = await apiFetch(`/mcp/instance/${id}/cluster/slot-migrations`);
      } catch (err) {
        if (err instanceof ApiHttpError && err.status === 404) {
          return unavailableOrNotFoundResult(id, 'Slot migration listing', false);
        }
        throw err;
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

server.tool(
  'get_slot_stats',
  "Get per-slot key counts and CPU usage (Valkey 8.0+ only). Use orderBy='cpu-usec' to find hot slots, or 'key-count' to find the most populated slots. Returns { slots, failedNodes }; failedNodes lists cluster primaries that did not answer, whose slots are missing. Returns an error message if not supported.",
  {
    orderBy: z
      .enum(['key-count', 'cpu-usec'])
      .optional()
      .describe("Sort order: 'key-count' or 'cpu-usec' (default 'key-count')"),
    limit: z.number().optional().describe('Max slots to return (default 20)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ orderBy, limit, instanceId }) =>
    withTelemetry('get_slot_stats', async () => {
      const id = resolveInstanceId(instanceId);
      const qs = buildQuery({ orderBy, limit });
      const data = await apiFetch(`/mcp/instance/${id}/cluster/slot-stats${qs}`);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

// --- Latency history ---

server.tool(
  'get_latency_history',
  "Get the full latency history for a named event (e.g. 'command', 'fast-command'). Call get_latency first to see which event names are available, then use this to investigate a specific event's trend over time.",
  {
    eventName: z
      .string()
      .regex(/^[a-zA-Z0-9_.-]+$/, 'Invalid event name')
      .describe('Latency event name to query'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ eventName, instanceId }) =>
    withTelemetry('get_latency_history', async () => {
      const id = resolveInstanceId(instanceId);
      const data = await apiFetch(
        `/mcp/instance/${id}/latency/history/${encodeURIComponent(eventName)}`,
      );
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

// --- ACL audit ---

server.tool(
  'get_acl_audit',
  'Get persisted ACL audit log entries from storage. Filter by username, reason (auth, command, key, channel), or time range. Use this to investigate why a connection is failing or audit access patterns.',
  {
    username: z.string().optional().describe('Filter by username'),
    reason: z.string().optional().describe('Filter by reason (auth, command, key, channel)'),
    startTime: z.number().optional().describe('Start time (Unix timestamp ms)'),
    endTime: z.number().optional().describe('End time (Unix timestamp ms)'),
    limit: z.number().optional().describe('Max entries to return'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ username, reason, startTime, endTime, limit, instanceId }) =>
    withTelemetry('get_acl_audit', async () => {
      const id = resolveInstanceId(instanceId);
      const qs = buildQuery({ username, reason, startTime, endTime, limit });
      const data = await apiFetch(`/mcp/instance/${id}/audit${qs}`);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

// --- Monitor lifecycle tools ---

if (MONITOR_TOOLS) {
  server.tool(
    'start_monitor',
    'Start the BetterDB monitor as a persistent background process. If already running, returns the existing URL. The monitor persists across MCP sessions and must be stopped explicitly with stop_monitor.',
    {
      port: z
        .number()
        .int()
        .min(1)
        .max(65535)
        .default(3001)
        .describe('Port for the monitor API (default 3001)'),
      storage: z
        .enum(['sqlite', 'memory'])
        .default('sqlite')
        .describe('Storage backend (default sqlite)'),
    },
    async ({ port, storage }) =>
      withTelemetry('start_monitor', async () => {
        try {
          const { startMonitor } = await import('./autostart.js');
          const result = await startMonitor({ persist: true, port, storage });
          session.switchTo(result.url, true);
          const status = result.alreadyRunning ? 'Monitor already running' : 'Monitor started';
          const note = result.owned
            ? ''
            : ' It was not started by this server, so stop_monitor will not stop it.';
          return {
            content: [{ type: 'text' as const, text: `${status} at ${result.url}.${note}` }],
          };
        } catch (err) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `Failed to start monitor: ${err instanceof Error ? err.message : String(err)}`,
              },
            ],
            isError: true,
          };
        }
      }, 'switched'),
  );
}

const CACHE_NAME_DESC =
  "Cache name as registered in __betterdb:caches (e.g. 'betterdb_scache_prod').";

server.tool(
  'cache_list',
  'List all caches (semantic_cache and agent_cache) registered for the active instance, with hit rate and total ops.',
  {
    instanceId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional()
      .describe('Connection ID; defaults to the active instance'),
  },
  async (params) =>
    withTelemetry('cache_list', async () => {
      try {
        const id = resolveInstanceId(params.instanceId);
        const data = (await apiFetch(`/mcp/instance/${id}/caches`)) as {
          caches: Array<{
            name: string;
            type: string;
            hit_rate: number;
            total_ops: number;
            status: string;
          }>;
        };
        if (isLicenseError(data)) {
          return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
        }
        if (data.caches.length === 0) {
          return {
            content: [{ type: 'text' as const, text: 'No caches registered for this instance.' }],
          };
        }
        const lines = data.caches.map(
          (c) =>
            `${c.name} (${c.type}, ${c.status}) — hit rate ${(c.hit_rate * 100).toFixed(1)}%, ops ${c.total_ops}`,
        );
        return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
      } catch (err) {
        return {
          content: [
            { type: 'text' as const, text: err instanceof Error ? err.message : String(err) },
          ],
          isError: true,
        };
      }
    }),
);

server.tool(
  'cache_health',
  'Detailed health for a single cache. Response branches by type: semantic_cache reports category_breakdown + uncertain_hit_rate; agent_cache reports tool_breakdown.',
  {
    cache_name: z.string().min(1).describe(CACHE_NAME_DESC),
    instanceId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional()
      .describe('Connection ID; defaults to the active instance'),
  },
  async (params) =>
    withTelemetry('cache_health', async () => {
      try {
        const id = resolveInstanceId(params.instanceId);
        const data = await apiFetch(
          `/mcp/instance/${id}/caches/${encodeURIComponent(params.cache_name)}/health`,
        );
        if (isLicenseError(data)) {
          return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
        }
        return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: 'text' as const, text: err instanceof Error ? err.message : String(err) },
          ],
          isError: true,
        };
      }
    }),
);

server.tool(
  'cache_threshold_recommendation',
  'Threshold-tuning recommendation for a semantic_cache, based on the rolling similarity-score window. Errors with INVALID_CACHE_TYPE on agent_cache.',
  {
    cache_name: z.string().min(1).describe(CACHE_NAME_DESC),
    category: z
      .string()
      .optional()
      .describe('Restrict to a single category; omit for the global threshold'),
    minSamples: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('Minimum samples required (default 100)'),
    instanceId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional()
      .describe('Connection ID; defaults to the active instance'),
  },
  async (params) =>
    withTelemetry('cache_threshold_recommendation', async () => {
      try {
        const id = resolveInstanceId(params.instanceId);
        const qs = new URLSearchParams();
        if (params.category !== undefined) {
          qs.set('category', params.category);
        }
        if (params.minSamples !== undefined) {
          qs.set('minSamples', String(params.minSamples));
        }
        const path = `/mcp/instance/${id}/caches/${encodeURIComponent(params.cache_name)}/threshold-recommendation${qs.size > 0 ? `?${qs}` : ''}`;
        const data = await apiFetch(path);
        if (isLicenseError(data)) {
          return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
        }
        return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: 'text' as const, text: err instanceof Error ? err.message : String(err) },
          ],
          isError: true,
        };
      }
    }),
);

server.tool(
  'cache_tool_effectiveness',
  'Per-tool hit rate, cost saved, and TTL recommendation for an agent_cache. Errors with INVALID_CACHE_TYPE on semantic_cache.',
  {
    cache_name: z.string().min(1).describe(CACHE_NAME_DESC),
    instanceId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional()
      .describe('Connection ID; defaults to the active instance'),
  },
  async (params) =>
    withTelemetry('cache_tool_effectiveness', async () => {
      try {
        const id = resolveInstanceId(params.instanceId);
        const data = await apiFetch(
          `/mcp/instance/${id}/caches/${encodeURIComponent(params.cache_name)}/tool-effectiveness`,
        );
        if (isLicenseError(data)) {
          return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
        }
        return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: 'text' as const, text: err instanceof Error ? err.message : String(err) },
          ],
          isError: true,
        };
      }
    }),
);

server.tool(
  'cache_similarity_distribution',
  'Histogram of recent similarity scores (20 buckets, width 0.1) for a semantic_cache. Errors on agent_cache.',
  {
    cache_name: z.string().min(1).describe(CACHE_NAME_DESC),
    category: z.string().optional().describe('Restrict to a single category'),
    window_hours: z
      .number()
      .int()
      .min(1)
      .max(168)
      .optional()
      .describe('Lookback window (default 24h, max 168h)'),
    instanceId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional()
      .describe('Connection ID; defaults to the active instance'),
  },
  async (params) =>
    withTelemetry('cache_similarity_distribution', async () => {
      try {
        const id = resolveInstanceId(params.instanceId);
        const qs = new URLSearchParams();
        if (params.category !== undefined) {
          qs.set('category', params.category);
        }
        if (params.window_hours !== undefined) {
          qs.set('windowHours', String(params.window_hours));
        }
        const path = `/mcp/instance/${id}/caches/${encodeURIComponent(params.cache_name)}/similarity-distribution${qs.size > 0 ? `?${qs}` : ''}`;
        const data = await apiFetch(path);
        if (isLicenseError(data)) {
          return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
        }
        return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: 'text' as const, text: err instanceof Error ? err.message : String(err) },
          ],
          isError: true,
        };
      }
    }),
);

server.tool(
  'cache_recent_changes',
  'Recent proposals for a single cache (any status), so agents can avoid re-proposing pending or recently-applied changes. Newest first.',
  {
    cache_name: z.string().min(1).describe(CACHE_NAME_DESC),
    limit: z
      .number()
      .int()
      .min(1)
      .max(200)
      .optional()
      .describe('Max proposals to return (default 20, max 200)'),
    instanceId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional()
      .describe('Connection ID; defaults to the active instance'),
  },
  async (params) =>
    withTelemetry('cache_recent_changes', async () => {
      try {
        const id = resolveInstanceId(params.instanceId);
        const qs = params.limit !== undefined ? `?limit=${params.limit}` : '';
        const data = await apiFetch(
          `/mcp/instance/${id}/caches/${encodeURIComponent(params.cache_name)}/recent-changes${qs}`,
        );
        if (isLicenseError(data)) {
          return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
        }
        return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: 'text' as const, text: err instanceof Error ? err.message : String(err) },
          ],
          isError: true,
        };
      }
    }),
);

server.tool(
  'cache_propose_threshold_adjust',
  'Propose a semantic-cache similarity-threshold change for review. Creates a pending proposal that requires human approval before any change is applied. Reasoning must be at least 20 characters.',
  {
    cache_name: z
      .string()
      .min(1)
      .describe("Name of the semantic cache (e.g. 'betterdb_scache_prod')"),
    new_threshold: z.number().min(0).max(2).describe('Proposed cosine-distance threshold, 0–2'),
    category: z
      .string()
      .nullable()
      .optional()
      .describe('Optional per-category override; null/undefined = global threshold'),
    reasoning: z.string().min(20).describe('Why the change is being proposed (≥20 chars)'),
    instanceId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional()
      .describe('Connection ID; defaults to the active instance'),
  },
  async (params) =>
    withTelemetry('cache_propose_threshold_adjust', async () => {
      try {
        const id = resolveInstanceId(params.instanceId);
        const data = (await apiRequest(
          'POST',
          `/mcp/instance/${id}/cache-proposals/threshold-adjust`,
          {
            cache_name: params.cache_name,
            new_threshold: params.new_threshold,
            category: params.category ?? null,
            reasoning: params.reasoning,
          },
        )) as { proposal_id: string; status: string; expires_at: number; warnings: string[] };
        if (isLicenseError(data)) {
          return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
        }
        return formatProposalText(data);
      } catch (err) {
        return {
          content: [
            { type: 'text' as const, text: err instanceof Error ? err.message : String(err) },
          ],
          isError: true,
        };
      }
    }),
);

server.tool(
  'cache_propose_tool_ttl_adjust',
  'Propose an agent-cache per-tool TTL change for review. Creates a pending proposal that requires human approval. Reasoning must be at least 20 characters.',
  {
    cache_name: z
      .string()
      .min(1)
      .describe("Name of the agent cache (e.g. 'betterdb_agentcache_prod')"),
    tool_name: z.string().min(1).describe('Tool whose TTL is being changed'),
    new_ttl_seconds: z
      .number()
      .int()
      .min(TTL_SECONDS_MIN)
      .max(TTL_SECONDS_MAX)
      .describe(`Proposed TTL in seconds (${TTL_SECONDS_MIN}–${TTL_SECONDS_MAX})`),
    reasoning: z.string().min(20).describe('Why the change is being proposed (≥20 chars)'),
    instanceId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional()
      .describe('Connection ID; defaults to the active instance'),
  },
  async (params) =>
    withTelemetry('cache_propose_tool_ttl_adjust', async () => {
      try {
        const id = resolveInstanceId(params.instanceId);
        const data = (await apiRequest(
          'POST',
          `/mcp/instance/${id}/cache-proposals/tool-ttl-adjust`,
          {
            cache_name: params.cache_name,
            tool_name: params.tool_name,
            new_ttl_seconds: params.new_ttl_seconds,
            reasoning: params.reasoning,
          },
        )) as { proposal_id: string; status: string; expires_at: number; warnings: string[] };
        if (isLicenseError(data)) {
          return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
        }
        return formatProposalText(data);
      } catch (err) {
        return {
          content: [
            { type: 'text' as const, text: err instanceof Error ? err.message : String(err) },
          ],
          isError: true,
        };
      }
    }),
);

server.tool(
  'cache_propose_invalidate',
  'Propose a cache invalidation for review. Filter shape depends on cache type: semantic_cache requires filter_kind=valkey_search + filter_expression; agent_cache requires filter_kind in (tool|key_prefix|session) + filter_value. Warns when estimated_affected exceeds 10000.',
  {
    cache_name: z.string().min(1).describe('Name of the cache to invalidate'),
    filter_kind: z
      .enum(['valkey_search', 'tool', 'key_prefix', 'session'])
      .describe(
        'Discriminator: valkey_search for semantic_cache; tool|key_prefix|session for agent_cache',
      ),
    filter_expression: z
      .string()
      .min(1)
      .optional()
      .describe('Required when filter_kind=valkey_search; FT.SEARCH filter'),
    filter_value: z
      .string()
      .min(1)
      .optional()
      .describe('Required when filter_kind in (tool|key_prefix|session); the matching value'),
    estimated_affected: z
      .number()
      .int()
      .min(0)
      .describe('Caller-estimated number of affected entries'),
    reasoning: z.string().min(20).describe('Why the invalidation is being proposed (≥20 chars)'),
    instanceId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional()
      .describe('Connection ID; defaults to the active instance'),
  },
  async (params) =>
    withTelemetry('cache_propose_invalidate', async () => {
      try {
        const id = resolveInstanceId(params.instanceId);
        const body: Record<string, unknown> = {
          cache_name: params.cache_name,
          filter_kind: params.filter_kind,
          estimated_affected: params.estimated_affected,
          reasoning: params.reasoning,
        };
        if (params.filter_kind === 'valkey_search') {
          if (!params.filter_expression) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: 'filter_expression is required when filter_kind=valkey_search',
                },
              ],
              isError: true,
            };
          }
          body.filter_expression = params.filter_expression;
        } else {
          if (!params.filter_value) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `filter_value is required when filter_kind=${params.filter_kind}`,
                },
              ],
              isError: true,
            };
          }
          body.filter_value = params.filter_value;
        }
        const data = (await apiRequest(
          'POST',
          `/mcp/instance/${id}/cache-proposals/invalidate`,
          body,
        )) as { proposal_id: string; status: string; expires_at: number; warnings: string[] };
        if (isLicenseError(data)) {
          return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
        }
        return formatProposalText(data);
      } catch (err) {
        return {
          content: [
            { type: 'text' as const, text: err instanceof Error ? err.message : String(err) },
          ],
          isError: true,
        };
      }
    }),
);

server.tool(
  'cache_list_pending_proposals',
  'List pending cache proposals for the active instance, newest first. Optionally filter by cache_name.',
  {
    cache_name: z.string().min(1).optional().describe('Restrict to a single cache'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(200)
      .optional()
      .describe('Max proposals to return (default 100, max 200)'),
    instanceId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional()
      .describe('Connection ID; defaults to the active instance'),
  },
  async (params) =>
    withTelemetry('cache_list_pending_proposals', async () => {
      try {
        const id = resolveInstanceId(params.instanceId);
        const qs = new URLSearchParams();
        if (params.cache_name !== undefined) {
          qs.set('cache_name', params.cache_name);
        }
        if (params.limit !== undefined) {
          qs.set('limit', String(params.limit));
        }
        const path = `/mcp/instance/${id}/cache-proposals/pending${qs.size > 0 ? `?${qs}` : ''}`;
        const data = await apiFetch(path);
        if (isLicenseError(data)) {
          return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
        }
        return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: 'text' as const, text: err instanceof Error ? err.message : String(err) },
          ],
          isError: true,
        };
      }
    }),
);

server.tool(
  'cache_get_proposal',
  'Fetch a single cache proposal by id, including its audit trail.',
  {
    proposal_id: z.string().min(1).describe('Proposal id (returned by cache_propose_*)'),
  },
  async (params) =>
    withTelemetry('cache_get_proposal', async () => {
      try {
        const data = await apiFetch(
          `/mcp/cache-proposals/${encodeURIComponent(params.proposal_id)}`,
        );
        if (isLicenseError(data)) {
          return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
        }
        return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: 'text' as const, text: err instanceof Error ? err.message : String(err) },
          ],
          isError: true,
        };
      }
    }),
);

server.tool(
  'cache_approve_proposal',
  'Approve a pending proposal. Synchronously applies the change to Valkey and returns the terminal status (applied|failed). Idempotent: a second call on an already-applied proposal returns the cached result.',
  {
    proposal_id: z.string().min(1).describe('Proposal id'),
    actor: z
      .string()
      .min(1)
      .optional()
      .describe('Optional actor identity stamped into the audit trail'),
  },
  async (params) =>
    withTelemetry('cache_approve_proposal', async () => {
      try {
        const body: Record<string, unknown> = {};
        if (params.actor !== undefined) {
          body.actor = params.actor;
        }
        const data = await apiRequest(
          'POST',
          `/mcp/cache-proposals/${encodeURIComponent(params.proposal_id)}/approve`,
          body,
        );
        if (isLicenseError(data)) {
          return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
        }
        return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: 'text' as const, text: err instanceof Error ? err.message : String(err) },
          ],
          isError: true,
        };
      }
    }),
);

server.tool(
  'cache_reject_proposal',
  'Reject a pending proposal. Optionally records a reason in the audit trail.',
  {
    proposal_id: z.string().min(1).describe('Proposal id'),
    reason: z
      .string()
      .min(1)
      .optional()
      .describe('Optional rejection reason recorded on the audit row'),
    actor: z
      .string()
      .min(1)
      .optional()
      .describe('Optional actor identity stamped into the audit trail'),
  },
  async (params) =>
    withTelemetry('cache_reject_proposal', async () => {
      try {
        const body: Record<string, unknown> = {};
        if (params.reason !== undefined) {
          body.reason = params.reason;
        }
        if (params.actor !== undefined) {
          body.actor = params.actor;
        }
        const data = await apiRequest(
          'POST',
          `/mcp/cache-proposals/${encodeURIComponent(params.proposal_id)}/reject`,
          body,
        );
        if (isLicenseError(data)) {
          return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
        }
        return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: 'text' as const, text: err instanceof Error ? err.message : String(err) },
          ],
          isError: true,
        };
      }
    }),
);

server.tool(
  'cache_edit_and_approve_proposal',
  'Edit an existing pending proposal and approve it in one step. Provide exactly one edit field matching the proposal type: new_threshold for threshold_adjust, new_ttl_seconds for tool_ttl_adjust. Invalidate proposals are not editable.',
  {
    proposal_id: z.string().min(1).describe('Proposal id'),
    new_threshold: z.number().min(0).max(2).optional().describe('For threshold_adjust proposals'),
    new_ttl_seconds: z
      .number()
      .int()
      .min(TTL_SECONDS_MIN)
      .max(TTL_SECONDS_MAX)
      .optional()
      .describe('For tool_ttl_adjust proposals'),
    actor: z
      .string()
      .min(1)
      .optional()
      .describe('Optional actor identity stamped into the audit trail'),
  },
  async (params) =>
    withTelemetry('cache_edit_and_approve_proposal', async () => {
      try {
        if (params.new_threshold === undefined && params.new_ttl_seconds === undefined) {
          return {
            content: [
              {
                type: 'text' as const,
                text: 'Either new_threshold or new_ttl_seconds is required',
              },
            ],
            isError: true,
          };
        }
        if (params.new_threshold !== undefined && params.new_ttl_seconds !== undefined) {
          return {
            content: [
              {
                type: 'text' as const,
                text: 'new_threshold and new_ttl_seconds are mutually exclusive — provide exactly one',
              },
            ],
            isError: true,
          };
        }
        const body: Record<string, unknown> = {};
        if (params.new_threshold !== undefined) {
          body.new_threshold = params.new_threshold;
        }
        if (params.new_ttl_seconds !== undefined) {
          body.new_ttl_seconds = params.new_ttl_seconds;
        }
        if (params.actor !== undefined) {
          body.actor = params.actor;
        }
        const data = await apiRequest(
          'POST',
          `/mcp/cache-proposals/${encodeURIComponent(params.proposal_id)}/edit-and-approve`,
          body,
        );
        if (isLicenseError(data)) {
          return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
        }
        return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
      } catch (err) {
        return {
          content: [
            { type: 'text' as const, text: err instanceof Error ? err.message : String(err) },
          ],
          isError: true,
        };
      }
    }),
);

function formatProposalText(data: {
  proposal_id: string;
  status: string;
  expires_at: number;
  warnings: string[];
}): ToolResult {
  const expiresAtIso = new Date(data.expires_at).toISOString();
  const lines = [
    `Proposal created: ${data.proposal_id}`,
    `Status: ${data.status}`,
    `Expires at: ${expiresAtIso}`,
  ];
  if (data.warnings && data.warnings.length > 0) {
    lines.push(`Warnings: ${data.warnings.join('; ')}`);
  }
  return {
    content: [{ type: 'text' as const, text: lines.join('\n') }],
  };
}

if (MONITOR_TOOLS) {
  server.tool(
    'stop_monitor',
    'Stop a persistent BetterDB monitor process that was previously started with start_monitor or --autostart --persist.',
    {},
    async () =>
      withTelemetry('stop_monitor', async () => {
        try {
          const { stopMonitor } = await import('./autostart.js');
          await flushTelemetry(session.target);
          const result = await stopMonitor();
          let text = result.message;
          const stopped = result.identified ? session.restoreAfterStop() : null;
          if (stopped) {
            dropTelemetry(stopped);
            text += ` Switched back to ${session.target.url}.`;
          } else if (result.identified && result.url && isSameMonitor(session.target.url, result.url)) {
            text += ` This session still points at ${session.target.url}, which is no longer running. Call start_monitor before using other tools.`;
          }
          return {
            content: [{ type: 'text' as const, text }],
          };
        } catch (err) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `Failed to stop monitor: ${err instanceof Error ? err.message : String(err)}`,
              },
            ],
            isError: true,
          };
        }
      }, 'switched'),
  );
}

// --- Memory tools ---
server.tool(
  'memory_stores',
  'List agent-memory stores discovered on an instance (name, capabilities, stats key).',
  { instanceId: z.string().optional().describe('Optional instance ID override') },
  async ({ instanceId }) =>
    withTelemetry('memory_stores', async () => {
      const id = resolveInstanceId(instanceId);
      const data = await apiFetch(`/mcp/instance/${id}/memory/stores`);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

server.tool(
  'memory_list',
  'List memories in a store, newest first, with optional scope and tag filters.',
  {
    memory_name: z.string().min(1).describe('The memory store name (from memory_stores)'),
    threadId: z.string().optional().describe('Filter by thread ID'),
    agentId: z.string().optional().describe('Filter by agent ID'),
    namespace: z.string().optional().describe('Filter by namespace'),
    tags: z.array(z.string()).optional().describe('Filter by tags (AND)'),
    limit: z.number().int().min(1).max(100).optional().describe('Max results (default 20)'),
    offset: z.number().int().min(0).optional().describe('Pagination offset'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async (params) =>
    withTelemetry('memory_list', async () => {
      const id = resolveInstanceId(params.instanceId);
      const query = new URLSearchParams();
      if (params.threadId !== undefined) query.set('threadId', params.threadId);
      if (params.agentId !== undefined) query.set('agentId', params.agentId);
      if (params.namespace !== undefined) query.set('namespace', params.namespace);
      if (params.tags !== undefined && params.tags.length > 0)
        query.set('tags', params.tags.join(','));
      if (params.limit !== undefined) query.set('limit', String(params.limit));
      if (params.offset !== undefined) query.set('offset', String(params.offset));
      const suffix = query.toString() ? `?${query.toString()}` : '';
      const data = await apiFetch(
        `/mcp/instance/${id}/memory/${encodeURIComponent(params.memory_name)}/list${suffix}`,
      );
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

server.tool(
  'memory_get',
  'Fetch a single memory by ID from a store.',
  {
    memory_name: z.string().min(1).describe('The memory store name (from memory_stores)'),
    id: z.string().min(1).describe('The memory ID'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async (params) =>
    withTelemetry('memory_get', async () => {
      const id = resolveInstanceId(params.instanceId);
      const data = await apiFetch(
        `/mcp/instance/${id}/memory/${encodeURIComponent(params.memory_name)}/get/${encodeURIComponent(params.id)}`,
      );
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

server.tool(
  'memory_stats',
  'Get item count, eviction count, and live config for a memory store.',
  {
    memory_name: z.string().min(1).describe('The memory store name (from memory_stores)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async (params) =>
    withTelemetry('memory_stats', async () => {
      const id = resolveInstanceId(params.instanceId);
      const data = await apiFetch(
        `/mcp/instance/${id}/memory/${encodeURIComponent(params.memory_name)}/stats`,
      );
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

server.tool(
  'memory_recall',
  'Recall memories from a store by a precomputed query vector (the caller supplies the embedding).',
  {
    memory_name: z.string().min(1).describe('The memory store name (from memory_stores)'),
    vector: z.array(z.number()).min(1).describe('Precomputed query embedding'),
    k: z.number().int().min(1).max(100).optional().describe('Max results'),
    threshold: z.number().min(0).max(2).optional().describe('Max cosine distance'),
    tags: z.array(z.string()).optional().describe('Filter by tags (AND)'),
    threadId: z.string().optional().describe('Filter by thread ID'),
    agentId: z.string().optional().describe('Filter by agent ID'),
    namespace: z.string().optional().describe('Filter by namespace'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async (params) =>
    withTelemetry('memory_recall', async () => {
      const id = resolveInstanceId(params.instanceId);
      const data = await apiRequest(
        'POST',
        `/mcp/instance/${id}/memory/${encodeURIComponent(params.memory_name)}/recall`,
        {
          vector: params.vector,
          k: params.k,
          threshold: params.threshold,
          tags: params.tags,
          scope: {
            threadId: params.threadId,
            agentId: params.agentId,
            namespace: params.namespace,
          },
        },
      );
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

// --- Memory forget tools (human-gated propose/approve) ---
server.tool(
  'memory_forget',
  'Propose forgetting memories (by id, or by scope/tags). Creates a pending proposal that a human must approve before anything is deleted.',
  {
    memory_name: z.string().min(1).describe('The memory store name (from memory_stores)'),
    id: z.string().optional().describe('Forget a single memory by id'),
    threadId: z.string().optional().describe('Scope: thread id'),
    agentId: z.string().optional().describe('Scope: agent id'),
    namespace: z.string().optional().describe('Scope: namespace'),
    tags: z.array(z.string()).optional().describe('Scope: forget memories carrying all these tags'),
    reasoning: z.string().min(20).describe('Why these memories should be forgotten (min 20 chars)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async (params) =>
    withTelemetry('memory_forget', async () => {
      const id = resolveInstanceId(params.instanceId);
      const data = (await apiRequest('POST', `/mcp/instance/${id}/memory-proposals/forget`, {
        memory_name: params.memory_name,
        id: params.id,
        scope: { threadId: params.threadId, agentId: params.agentId, namespace: params.namespace },
        tags: params.tags,
        reasoning: params.reasoning,
      })) as { proposal_id: string; status: string; expires_at: number; warnings: string[] };
      return formatProposalText(data);
    }),
);

server.tool(
  'memory_list_pending_forgets',
  'List pending forget proposals awaiting approval on an instance.',
  {
    memory_name: z.string().optional().describe('Filter by memory store name'),
    limit: z.number().int().min(1).max(200).optional().describe('Max results (default 50)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async (params) =>
    withTelemetry('memory_list_pending_forgets', async () => {
      const id = resolveInstanceId(params.instanceId);
      const query = new URLSearchParams();
      if (params.memory_name !== undefined) query.set('memory_name', params.memory_name);
      if (params.limit !== undefined) query.set('limit', String(params.limit));
      const suffix = query.toString() ? `?${query.toString()}` : '';
      const data = await apiFetch(`/mcp/instance/${id}/memory-proposals/pending${suffix}`);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

server.tool(
  'memory_approve_forget',
  'Approve a pending forget proposal, applying the deletion against the live store.',
  {
    proposal_id: z
      .string()
      .min(1)
      .describe('The proposal id (from memory_forget or memory_list_pending_forgets)'),
    actor: z.string().optional().describe('Who is approving (recorded in the audit log)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async (params) =>
    withTelemetry('memory_approve_forget', async () => {
      resolveInstanceId(params.instanceId);
      const data = await apiRequest(
        'POST',
        `/mcp/memory-proposals/${encodeURIComponent(params.proposal_id)}/approve`,
        {
          actor: params.actor,
        },
      );
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

server.tool(
  'memory_reject_forget',
  'Reject a pending forget proposal without deleting anything.',
  {
    proposal_id: z.string().min(1).describe('The proposal id'),
    reason: z.string().optional().describe('Why the proposal is being rejected'),
    actor: z.string().optional().describe('Who is rejecting (recorded in the audit log)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async (params) =>
    withTelemetry('memory_reject_forget', async () => {
      resolveInstanceId(params.instanceId);
      const data = await apiRequest(
        'POST',
        `/mcp/memory-proposals/${encodeURIComponent(params.proposal_id)}/reject`,
        {
          reason: params.reason,
          actor: params.actor,
        },
      );
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      };
    }),
);

server.tool(
  'ai_list_instances',
  'List AI component instances (semantic caches, agent caches, agent memory stores, retrieval pipelines) auto-discovered on the connected Valkey/Redis instance, with liveness and the latest stored metrics sample. This is the superset discovery view across all AI components — use cache_list for cache-specific live stats and memory_stores for memory-store details. Use the returned instance field value as the field parameter of ai_instance_history.',
  {
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ instanceId }) =>
    withTelemetry('ai_list_instances', async () => {
      const id = resolveInstanceId(instanceId);
      const data = await apiFetch(`/mcp/instance/${id}/ai/instances`);
      if (isLicenseError(data)) {
        return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
      }
      return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
    }),
);

server.tool(
  'ai_instance_history',
  'Get the stored metrics time-series for one AI component instance (hits, misses, hit rate, cost saved, evictions, item count, index size, threshold). Use ai_list_instances first to find the instance field identifier. Use this to see trends: hit-rate degradation, growth, threshold drift.',
  {
    field: z.string().describe('Instance field identifier from ai_list_instances'),
    hours: z
      .number()
      .int()
      .min(1)
      .max(168)
      .optional()
      .describe('Look-back window in whole hours, 1-168 (default 24)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ field, hours, instanceId }) =>
    withTelemetry('ai_instance_history', async () => {
      const id = resolveInstanceId(instanceId);
      const qs = buildQuery({ hours });
      const data = await apiFetch(
        `/mcp/instance/${id}/ai/instances/${encodeURIComponent(field)}/history${qs}`,
      );
      if (isLicenseError(data)) {
        return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
      }
      return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
    }),
);

server.tool(
  'list_ai_traces',
  'List recent AI application traces ingested via OpenTelemetry (LLM calls, cache lookups, memory recalls, retrieval spans). Not tied to a Valkey instance — traces come from instrumented AI apps. Use get_ai_trace for a full span waterfall and correlate_ai_trace to join a trace with live Valkey state.',
  {
    hours: z
      .number()
      .int()
      .min(1)
      .max(168)
      .optional()
      .describe('Look-back window in whole hours, 1-168 (default 1)'),
    service: z.string().optional().describe('Filter by emitting service name'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .optional()
      .describe('Max traces to return, 1-1000 (default 100)'),
  },
  async ({ hours, service, limit }) =>
    withTelemetry('list_ai_traces', async () => {
      const qs = buildQuery({ hours, service, limit });
      const data = await apiFetch(`/mcp/ai/traces${qs}`);
      if (isLicenseError(data)) {
        return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
      }
      return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
    }),
);

server.tool(
  'get_ai_trace',
  'Get the full span waterfall for one AI trace: every span with timing, parent relationships, and attributes (model, cache hit/miss, similarity scores). Use list_ai_traces to find trace IDs.',
  {
    traceId: z.string().describe('Trace ID from list_ai_traces'),
  },
  async ({ traceId }) =>
    withTelemetry('get_ai_trace', async () => {
      const data = await apiFetch(`/mcp/ai/traces/${encodeURIComponent(traceId)}`);
      if (isLicenseError(data)) {
        return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
      }
      return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
    }),
);

server.tool(
  'correlate_ai_trace',
  'Explain WHY a trace behaved the way it did by joining its cache/memory spans with live Valkey state: does the key still exist, what is its TTL, what threshold was active, what is the index state. The strongest tool for diagnosing unexpected cache misses or stale memory recalls. Requires a selected instance (the one the AI components run on).',
  {
    traceId: z.string().describe('Trace ID from list_ai_traces'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ traceId, instanceId }) =>
    withTelemetry('correlate_ai_trace', async () => {
      const id = resolveInstanceId(instanceId);
      const data = await apiFetch(
        `/mcp/instance/${id}/ai/traces/${encodeURIComponent(traceId)}/correlate`,
      );
      if (isLicenseError(data)) {
        return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
      }
      return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
    }),
);

server.tool(
  'get_forecast',
  'Get a capacity forecast for one metric: current trajectory and projected time until the resource ceiling is hit. Metric kinds: opsPerSec, usedMemory, cpuTotal, memFragmentation. Use for capacity planning ("when does memory run out at current growth?").',
  {
    metricKind: z
      .enum(['opsPerSec', 'usedMemory', 'cpuTotal', 'memFragmentation'])
      .describe('Metric to forecast'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ metricKind, instanceId }) =>
    withTelemetry('get_forecast', async () => {
      const id = resolveInstanceId(instanceId);
      let data: unknown;
      try {
        data = await apiFetch(`/mcp/instance/${id}/forecast/${metricKind}`);
      } catch (err) {
        if (err instanceof ApiHttpError && err.status === 404) {
          return unavailableResult('Metric forecasting', false);
        }
        throw err;
      }
      if (isLicenseError(data)) {
        return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
      }
      return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
    }),
);

server.tool(
  'get_latency_regressions',
  'Get detected latency regressions (sustained p99 command-latency degradations vs baseline) from persisted storage. Companion to get_anomalies: same event store, pre-filtered to latency regressions. Use when investigating "the database got slower".',
  {
    limit: z.number().optional().describe('Max events to return (default 100)'),
    startTime: z.number().optional().describe('Start time (Unix timestamp ms, default 24h ago)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ limit, startTime, instanceId }) =>
    withTelemetry('get_latency_regressions', async () => {
      const id = resolveInstanceId(instanceId);
      const qs = buildQuery({ limit, startTime, metricType: 'command_p99' });
      let data: unknown;
      try {
        data = await apiFetch(`/mcp/instance/${id}/history/anomalies${qs}`);
      } catch (err) {
        if (err instanceof ApiHttpError && err.status === 404) {
          return unavailableResult('Latency regression detection');
        }
        throw err;
      }
      if (isLicenseError(data)) {
        return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
      }
      return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
    }),
);

server.tool(
  'get_incident_timeline',
  'Get anomaly incidents as ordered timelines. Anomalies on one instance or topology that follow each other closely are grouped into one incident, in the order they happened, with any matched multi-step sequence pattern and a recovery status (active, recovering, recovered, degraded when signals stay open long after the incident went quiet, or unknown when recovery can no longer be measured, with those metrics in recovery.unknownSignals). An entry that is about one cluster node names it in `node` (`nodeId`, `address`, `role`, plus `shardId` and `availabilityZone` when known, and `collected`: false when no connection of the monitor points at that node, so its own metrics are not gathered; `connectionId` names the connection that collects it). A sequence match can carry `values`: the settings its recommendations name, each with the current value and a target computed from the instance (setting, current, target, unit, and nodeAddr when the value is for one node). A hard output-buffer target includes the soft limit when that buffer is already past it. Use to answer "what happened, in what order, and has it recovered".',
  {
    limit: z.number().optional().describe('Max incidents to return, newest first (default 20)'),
    startTime: z.number().optional().describe('Start time (Unix timestamp ms, default 24h ago)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ limit, startTime, instanceId }) =>
    withTelemetry('get_incident_timeline', async () => {
      const id = resolveInstanceId(instanceId);
      const qs = buildQuery({ limit, startTime });
      let data: unknown;
      try {
        data = await apiFetch(`/mcp/instance/${id}/history/incidents${qs}`);
      } catch (err) {
        if (err instanceof ApiHttpError && err.status === 404) {
          return unavailableResult('Anomaly detection');
        }
        throw err;
      }
      if (isLicenseError(data)) {
        return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
      }
      return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
    }),
);

server.tool(
  'get_replication_divergence',
  'Get replication divergence for a primary: the per-replica offset gap series (bytes behind as the primary sees it, write rate, seconds behind, `replicaGapBytes` as the replica reports it with `replicaView` saying whether it could be read (`ok`, `unreachable`, `replid_mismatch`, `not_replica`, or null when it was not sampled), live alert level, `behind` when it lags under the alert thresholds or has an event left open by a restart, or `unobserved` when the replica is not connected) and the divergence events from the anomaly store; `eventsUnavailable: true` means the events could not be read, not that there are none. Use when a replica is falling behind under write load, to see whether the gap is growing, at a ceiling, or not closing after the burst, and whether the replica agrees with the primary on how far behind it is. Companion to get_anomalies.',
  {
    limit: z.number().optional().describe('Max divergence events to return (default 100)'),
    startTime: z
      .number()
      .optional()
      .describe('Start time (Unix timestamp ms; default 1h ago for the gap series, 24h ago for events)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ limit, startTime, instanceId }) =>
    withTelemetry('get_replication_divergence', async () => {
      const id = resolveInstanceId(instanceId);
      const qs = buildQuery({ limit, startTime });
      let data: unknown;
      try {
        data = await apiFetch(`/mcp/instance/${id}/history/replication-divergence${qs}`);
      } catch (err) {
        if (err instanceof ApiHttpError && err.status === 404) {
          return unavailableOrNotFoundResult(id, 'Replication divergence detection');
        }
        throw err;
      }
      if (isLicenseError(data)) {
        return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
      }
      return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
    }),
);

server.tool(
  'get_largest_keys',
  'Get the largest keys from key analytics snapshots, ranked by measured memory usage. Coverage note: snapshots track the biggest collections by element count, so a memory-heavy key with few elements may not be tracked. Companion to get_hot_keys, which ranks by access frequency. Use to find memory hogs, bloated hashes/sets, or candidates for TTL/eviction. Requires BetterDB Pro (keyAnalytics).',
  {
    limit: z.number().optional().describe('Max keys to return (default 50)'),
    startTime: z.number().optional().describe('Start time (Unix timestamp ms)'),
    endTime: z.number().optional().describe('End time (Unix timestamp ms)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ limit, startTime, endTime, instanceId }) =>
    withTelemetry('get_largest_keys', async () => {
      const id = resolveInstanceId(instanceId);
      const qs = buildQuery({ limit, startTime, endTime });
      let data: unknown;
      try {
        data = await apiFetch(`/mcp/instance/${id}/largest-keys${qs}`);
      } catch (err) {
        if (err instanceof ApiHttpError && err.status === 404) {
          return unavailableResult('Key analytics');
        }
        throw err;
      }
      if (isLicenseError(data)) {
        return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
      }
      return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
    }),
);

server.tool(
  'get_vector_indexes',
  'Get health details for every vector search index on the instance: document count, memory usage, indexing failures, and percent indexed. Requires the Search module (valkey-search / RediSearch) on the connection — errors clearly if absent. Use to diagnose incomplete indexing or index memory growth.',
  {
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ instanceId }) =>
    withTelemetry('get_vector_indexes', async () => {
      const id = resolveInstanceId(instanceId);
      const data = await apiFetch(`/mcp/instance/${id}/vector-indexes`);
      if (isLicenseError(data)) {
        return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
      }
      return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
    }),
);

server.tool(
  'get_inference_latency',
  'Get the FT.SEARCH latency profile: p50/p95/p99 per vector index over the sampling window, plus SLA breach status per index. sla is null when BetterDB Pro inference SLA monitoring is absent or unlicensed, and an empty array when it is active with no indexes configured. More specific than get_latency, which covers general command latency. Use to answer "are vector searches meeting their latency budget?".',
  {
    windowMs: z
      .number()
      .int()
      .min(1000)
      .optional()
      .describe('Profile window in whole milliseconds, minimum 1000 (service default if omitted)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ windowMs, instanceId }) =>
    withTelemetry('get_inference_latency', async () => {
      const id = resolveInstanceId(instanceId);
      const qs = buildQuery({ windowMs });
      const data = await apiFetch(`/mcp/instance/${id}/inference-latency${qs}`);
      if (isLicenseError(data)) {
        return { content: [{ type: 'text' as const, text: licenseErrorResult(data) }] };
      }
      return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
    }),
);

// --- Capacity & scaling ---

server.tool(
  'get_scaling_readiness',
  'Get the current scaling readiness score (0-100) for the instance with its band (green/amber/red), the binding dimension, a one-line summary, and a per-dimension breakdown (memory, connections, CPU, throughput trend, keyspace growth). Answers "how much headroom is left before this instance needs to scale?". Pair with get_forecast for time-to-ceiling on a single metric.',
  {
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ instanceId }) =>
    withTelemetry('get_scaling_readiness', async () => {
      const id = resolveInstanceId(instanceId);
      return runReadTool(`/mcp/instance/${id}/scaling-readiness`, 'Scaling readiness', false);
    }),
);

server.tool(
  'get_scaling_readiness_history',
  'Get stored scaling readiness scores over time (score, band, binding dimension and dimension breakdown per point). The range is split into at most maxPoints (default 150) buckets, each keeping its lowest score so dips are never dropped; the sampling field gives the stored row count. Use to see whether headroom is shrinking and which dimension became binding. Rate-limited. Requires BetterDB Pro (scalingReadinessHistory).',
  {
    startTime: z.number().int().min(0).optional().describe('Start time (Unix timestamp ms, default 7 days before endTime)'),
    endTime: z.number().int().min(0).optional().describe('End time (Unix timestamp ms, default now). Range may not exceed 90 days'),
    maxPoints: z.number().int().min(2).max(1000).optional().describe('Max points returned across all series (default 150)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ startTime, endTime, maxPoints, instanceId }) =>
    withTelemetry('get_scaling_readiness_history', async () => {
      const id = resolveInstanceId(instanceId);
      const qs = buildQuery({ startTime, endTime, maxPoints });
      return runReadTool(`/mcp/instance/${id}/scaling-readiness/history${qs}`, 'Scaling readiness history', true);
    }),
);

server.tool(
  'get_cache_size_estimate',
  'Get the Cache Size Simulator snapshot: sampled dataset size estimate (total bytes with 95% CI, per-type breakdown), current memory state (used memory, maxmemory, eviction policy, total keys) and fitted daily key/byte growth. Status is "sampling" (with progress), "ready", "failed", or "none" when nothing has been sampled yet. Results are cached for 15 minutes. Poll without refresh until status is ready; refresh=true starts a SCAN + MEMORY USAGE sampling job and is limited to 10 calls/min. Use to answer "how much memory does this dataset really need?". Requires BetterDB Pro (cacheSizeSimulator).',
  {
    refresh: z.boolean().optional().describe('Start a fresh sampling job (default false: only read the current estimate or job status)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ refresh, instanceId }) =>
    withTelemetry('get_cache_size_estimate', async () => {
      const id = resolveInstanceId(instanceId);
      return refresh === true
        ? runReadTool(`/mcp/instance/${id}/cache-simulator/refresh`, 'Cache size simulator', true, 'POST')
        : runReadTool(`/mcp/instance/${id}/cache-simulator`, 'Cache size simulator', true);
    }),
);

// --- LLM KV cache (LMCache) ---

server.tool(
  'get_kv_cache_status',
  'Get LMCache KV-cache status for the instance: whether LMCache keys were detected, the latest and recent footprint snapshots (matched LMCache keys, estimated bytes, share of used memory, no-TTL and orphan ratios, evicted keys), the footprint collection interval, and the linked vLLM/SGLang engines (scrape URLs are reduced to scheme://host/path; credentials are never returned). Start here for "is our LLM KV cache healthy?". Requires BetterDB Pro (kvCacheMonitoring).',
  {
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ instanceId }) =>
    withTelemetry('get_kv_cache_status', async () => {
      const id = resolveInstanceId(instanceId);
      return runReadTool(`/mcp/instance/${id}/kv-cache/status`, 'KV cache monitoring', true);
    }),
);

server.tool(
  'get_kv_cache_hit_rate',
  'Get LMCache token counters (requested vs hit tokens) and hit-rate history from linked inference engines, bucketed per engine and per model (bucket width grows with the range), plus the overall hit rate for the range. Buckets are merged into wider ones until at most maxPoints (default 150) remain across all engine/model series; token counters are summed and the hit rate recomputed per merged bucket, so no bucket is dropped. With more series than maxPoints, each series becomes one bucket and only the busiest are kept (sampling.omittedSeries counts the rest). Rate-limited. Optionally filter to one engine (id from get_kv_cache_status) or one model. Use to answer "did the KV-cache hit rate drop, and for which model?". Requires BetterDB Pro (kvCacheMonitoring).',
  {
    startTime: z.number().int().min(0).optional().describe('Start time (Unix timestamp ms, default 24h before endTime)'),
    endTime: z.number().int().min(0).optional().describe('End time (Unix timestamp ms, default now). Range may not exceed 31 days'),
    engineId: z.string().max(200).optional().describe('Restrict to one linked engine id'),
    model: z.string().max(200).optional().describe('Restrict to one model name'),
    maxPoints: z.number().int().min(2).max(1000).optional().describe('Max points returned across all series (default 150)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ startTime, endTime, engineId, model, maxPoints, instanceId }) =>
    withTelemetry('get_kv_cache_hit_rate', async () => {
      const id = resolveInstanceId(instanceId);
      const qs = buildQuery({ startTime, endTime, engineId, model, maxPoints });
      return runReadTool(`/mcp/instance/${id}/kv-cache/hit-rate${qs}`, 'KV cache monitoring', true);
    }),
);

server.tool(
  'get_kv_cache_footprint_history',
  'Get stored LMCache footprint snapshots over time (matched KV-cache keys, estimated bytes held in Valkey, share of used memory, evicted keys, per-model footprint, primaries scanned). The snapshots are downsampled to maxPoints (default 150) with evenly spaced original snapshots, first and last kept; the sampling field says how. Rate-limited. Use to see KV-cache memory growth or eviction pressure on the Valkey side. Requires BetterDB Pro (kvCacheMonitoring).',
  {
    startTime: z.number().int().min(0).optional().describe('Start time (Unix timestamp ms, default 24h before endTime)'),
    endTime: z.number().int().min(0).optional().describe('End time (Unix timestamp ms, default now). Range may not exceed 31 days'),
    maxPoints: z.number().int().min(2).max(1000).optional().describe('Max points returned across all series (default 150)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ startTime, endTime, maxPoints, instanceId }) =>
    withTelemetry('get_kv_cache_footprint_history', async () => {
      const id = resolveInstanceId(instanceId);
      const qs = buildQuery({ startTime, endTime, maxPoints });
      return runReadTool(`/mcp/instance/${id}/kv-cache/footprint-history${qs}`, 'KV cache monitoring', true);
    }),
);

// --- Security & fleet ---

server.tool(
  'get_cve_exposure',
  'Get published CVEs matching the instance\'s running Valkey/Redis version(s) — per node for clusters, with version drift, nodes that could not be scanned, and whether the scan is partial — together with advisory dataset health (age, per-source status). May run and store a new scan if none is cached. Rate-limited. Use to answer "is this instance exposed to known vulnerabilities?". Works for externally monitored (OTLP-pushed) instances too.',
  {
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ instanceId }) =>
    withTelemetry('get_cve_exposure', async () => {
      const id = resolveInstanceId(instanceId);
      return runReadTool(`/mcp/instance/${id}/cve`, 'CVE inspection', false);
    }),
);

server.tool(
  'get_fleet_summary',
  'Get a fleet-wide health overview of every registered instance: overall status, and per instance up/down state, uptime, memory used vs max, ops/sec, connected clients, replication role, last seen, and a CVE rollup. Not scoped to the selected instance. Start here when asked "how is everything doing?" before drilling into one instance.',
  {},
  async () =>
    withTelemetry('get_fleet_summary', async () => {
      return runReadTool('/mcp/fleet/summary', 'Fleet summary', false);
    }),
);

// --- Key analytics ---

server.tool(
  'get_key_analytics_summary',
  'Get the keyspace summary from key analytics snapshots — total patterns, keys and memory, hot/cold/stale key counts, keys expiring soon, and a per-pattern breakdown — plus the list of logical databases with stored analytics. Pass db to scope to one logical database. summary is null for a cluster member whose analytics are collected on its seed connection (query the seed instance). Companion to get_largest_keys and get_key_patterns. Requires BetterDB Pro (keyAnalytics).',
  {
    startTime: z.number().int().min(0).optional().describe('Start time (Unix timestamp ms)'),
    endTime: z.number().int().min(0).optional().describe('End time (Unix timestamp ms)'),
    db: z.number().int().min(0).optional().describe('Logical database index (default: all)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ startTime, endTime, db, instanceId }) =>
    withTelemetry('get_key_analytics_summary', async () => {
      const id = resolveInstanceId(instanceId);
      const qs = buildQuery({ startTime, endTime, db });
      return runReadTool(`/mcp/instance/${id}/key-analytics/summary${qs}`, 'Key analytics', true);
    }),
);

server.tool(
  'get_key_patterns',
  'Get key-pattern snapshots from key analytics: per normalized key pattern (e.g. user:*), key count, memory (total / avg / max), keys with a TTL, keys expiring soon, and hot / cold / stale counts. Returns the latest snapshot of each logical database only (each row carries its db and timestamp; snapshotTimestamps lists them). Every pattern of those snapshots is ranked by key count before limit (max 500) is applied to the total; totalPatterns says how many there were. Optionally filter to one pattern or logical database. Use to find which key families dominate memory or lack TTLs. Requires BetterDB Pro (keyAnalytics).',
  {
    pattern: z.string().max(512).optional().describe('Exact pattern to filter on, as returned by this tool'),
    db: z.number().int().min(0).optional().describe('Logical database index (default: all)'),
    limit: z.number().int().min(1).max(500).optional().describe('Max rows in total across databases (default 50, max 500)'),
    startTime: z.number().int().min(0).optional().describe('Start time (Unix timestamp ms)'),
    endTime: z.number().int().min(0).optional().describe('End time (Unix timestamp ms)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ pattern, db, limit, startTime, endTime, instanceId }) =>
    withTelemetry('get_key_patterns', async () => {
      const id = resolveInstanceId(instanceId);
      const qs = buildQuery({ pattern, db, limit, startTime, endTime });
      return runReadTool(`/mcp/instance/${id}/key-analytics/patterns${qs}`, 'Key analytics', true);
    }),
);

server.tool(
  'get_key_pattern_trend',
  'Get the time series for one key pattern (key count and memory over time) from key analytics snapshots, downsampled to maxPoints (default 150) with evenly spaced original points, first and last kept; the sampling field says how. Rate-limited. Use after get_key_patterns to see whether a key family is growing. Requires BetterDB Pro (keyAnalytics).',
  {
    pattern: z.string().min(1).max(512).describe('Pattern from get_key_patterns, e.g. user:*'),
    startTime: z.number().int().min(0).optional().describe('Start time (Unix timestamp ms, default 7 days before endTime)'),
    endTime: z.number().int().min(0).optional().describe('End time (Unix timestamp ms, default now). Range may not exceed 90 days'),
    db: z.number().int().min(0).optional().describe('Logical database index (default: all)'),
    maxPoints: z.number().int().min(2).max(1000).optional().describe('Max points returned across all series (default 150)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ pattern, startTime, endTime, db, maxPoints, instanceId }) =>
    withTelemetry('get_key_pattern_trend', async () => {
      const id = resolveInstanceId(instanceId);
      const qs = buildQuery({ pattern, startTime, endTime, db, maxPoints });
      return runReadTool(`/mcp/instance/${id}/key-analytics/patterns/trend${qs}`, 'Key analytics', true);
    }),
);

// --- MONITOR capture sessions ---

server.tool(
  'list_capture_sessions',
  'List recent MONITOR capture sessions on the instance (newest first): id, status, source (manual / trigger / schedule), start/end, duration, captured line and byte counts, termination reason, target node, and fan-out node count. Use to find a capture to analyze with get_capture_cross_reference.',
  {
    limit: z.number().int().min(1).max(100).optional().describe('Max sessions (default 20, max 100)'),
    status: z
      .enum(['running', 'completed', 'truncated', 'failed', 'skipped'])
      .optional()
      .describe('Filter by session status'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ limit, status, instanceId }) =>
    withTelemetry('list_capture_sessions', async () => {
      const id = resolveInstanceId(instanceId);
      const qs = buildQuery({ limit, status });
      return runReadTool(`/mcp/instance/${id}/monitor/sessions${qs}`, 'MONITOR capture sessions', false);
    }),
);

server.tool(
  'get_capture_cross_reference',
  'Diff a MONITOR capture against the instance\'s recent history: command shapes never seen in the baseline, hot keys that entered the top 50 or changed rank, slowlog verbs whose slow rate exceeds the baseline p95, and ACL/audit activity during the capture. Reads every chunk of the capture and up to 100k slowlog rows; call once per session. Rate-limited. New command shapes are capped to the 50 most frequent (newShapesOmitted counts the rest) and EVAL/FCALL script bodies are truncated. Use to answer "what was different about traffic during this capture?". The session must belong to the selected instance.',
  {
    sessionId: z.string().uuid().describe('Capture session id from list_capture_sessions'),
    baseline: z
      .enum(['6h', '24h', '7d', 'same-hour-last-week'])
      .optional()
      .describe('Baseline window before the capture (default 24h)'),
    instanceId: z.string().optional().describe('Optional instance ID override'),
  },
  async ({ sessionId, baseline, instanceId }) =>
    withTelemetry('get_capture_cross_reference', async () => {
      const id = resolveInstanceId(instanceId);
      const qs = buildQuery({ baseline });
      return runReadTool(
        `/mcp/instance/${id}/monitor/sessions/${encodeURIComponent(sessionId)}/cross-reference${qs}`,
        'MONITOR capture sessions',
        false,
      );
    }),
);

try {
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await stopTelemetry();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.stdin.on('end', shutdown);

  if (AUTOSTART) {
    const { startMonitor } = await import('./autostart.js');
    const result = await startMonitor({
      persist: PERSIST,
      port: MONITOR_PORT,
      storage: MONITOR_STORAGE,
    });
    session.switchTo(result.url, true);
  }

  initTelemetry(sendTelemetry);

  const transport = new StdioServerTransport();
  await server.connect(transport);
} catch (error) {
  console.error(
    `Failed to start MCP server: ${error instanceof Error ? error.message : 'unknown error'}`,
  );
  process.exit(1);
}
