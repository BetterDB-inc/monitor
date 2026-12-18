import { globMatches } from '../../session-explorer/glob-match';

/**
 * valkey-proxy answers CONFIG GET only when every node gives the same reply,
 * so a pattern that includes a per-node setting (port, dir, pidfile, ...)
 * fails as a whole: `CONFIG GET *` always does. These are asked one by one
 * instead: the settings the monitor reads, and the common tuning ones.
 */
export const PROXY_CONFIG_KEYS = [
  'acllog-max-len',
  'active-expire-effort',
  'activedefrag',
  'appendfsync',
  'appendonly',
  'client-output-buffer-limit',
  'cluster-allow-reads-when-down',
  'cluster-crc-enabled',
  'cluster-enabled',
  'cluster-node-timeout',
  'cluster-require-full-coverage',
  'commandlog-execution-slower-than',
  'commandlog-large-reply-max-len',
  'commandlog-large-request-max-len',
  'commandlog-reply-larger-than',
  'commandlog-request-larger-than',
  'commandlog-slow-execution-max-len',
  'databases',
  'hz',
  'io-threads',
  'latency-monitor-threshold',
  'latency-tracking',
  'lazyfree-lazy-eviction',
  'lazyfree-lazy-expire',
  'lazyfree-lazy-server-del',
  'lazyfree-lazy-user-del',
  'lfu-decay-time',
  'lfu-log-factor',
  'maxclients',
  'maxmemory',
  'maxmemory-clients',
  'maxmemory-policy',
  'maxmemory-samples',
  'notify-keyspace-events',
  'prefetch-batch-max-size',
  'protected-mode',
  'repl-backlog-size',
  'repl-diskless-sync',
  'save',
  'slowlog-log-slower-than',
  'slowlog-max-len',
  'stop-writes-on-bgsave-error',
  'tcp-keepalive',
  'timeout',
];

/** The PROXY_CONFIG_KEYS a CONFIG GET glob matches. */
export function proxyConfigKeys(pattern: string): string[] {
  const glob = pattern.toLowerCase();
  return PROXY_CONFIG_KEYS.filter((key) => globMatches(glob, key));
}

/** Stands for a setting whose value isn't the same on every node. */
export const DIFFERS_BETWEEN_NODES = '(differs between nodes)';

/** valkey-proxy's reply when its nodes give different answers. */
export function isNotSameError(error: unknown): boolean {
  return error instanceof Error && /all responses not same/i.test(error.message);
}
