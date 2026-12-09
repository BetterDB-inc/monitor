import { SECRET_CONFIG_PARAMETERS } from '@betterdb/shared';
import { InfoParser } from '@app/database/parsers/info.parser';

type Version = [major: number, minor: number];

export interface ConfigServer {
  type: 'valkey' | 'redis';
  version: string;
}

export type DriftGroup = 'diagnostics' | 'encoding thresholds';

export interface DriftParameter {
  // The name Valkey 8.1 and later use. Ignores and findings are keyed by it on every server.
  name: string;
  alias?: string;
  // Servers older than this know the pair only by its alias; null: never by the name.
  nameSince?: { valkey: Version; redis: Version | null };
  valkey: Version | null;
  redis: Version | null;
  group: DriftGroup;
}

export const ENCODING_THRESHOLD_NOTE =
  'Applies to keys as they are written; existing keys keep their encoding until then.';

const ANY_VALKEY: Version = [7, 2];
const REDIS_7: Version = [7, 0];
const COMMANDLOG: { valkey: Version; redis: Version | null } = { valkey: [8, 1], redis: null };

const diagnostics = (
  name: string,
  valkey: Version | null = ANY_VALKEY,
  redis: Version | null = REDIS_7,
): DriftParameter => ({ name, valkey, redis, group: 'diagnostics' });

const encoding = (name: string, alias?: string, redis: Version = REDIS_7): DriftParameter => ({
  name,
  ...(alias ? { alias } : {}),
  valkey: ANY_VALKEY,
  redis,
  group: 'encoding thresholds',
});

// Default deny: a parameter not listed here is never read for drift, proposed or set.
export const CONFIG_DRIFT_PARAMETERS: readonly DriftParameter[] = [
  {
    ...diagnostics('commandlog-execution-slower-than'),
    alias: 'slowlog-log-slower-than',
    nameSince: COMMANDLOG,
  },
  {
    ...diagnostics('commandlog-slow-execution-max-len'),
    alias: 'slowlog-max-len',
    nameSince: COMMANDLOG,
  },
  diagnostics('commandlog-request-larger-than', [8, 1], null),
  diagnostics('commandlog-large-request-max-len', [8, 1], null),
  diagnostics('commandlog-reply-larger-than', [8, 1], null),
  diagnostics('commandlog-large-reply-max-len', [8, 1], null),
  diagnostics('latency-monitor-threshold'),
  diagnostics('latency-tracking'),
  diagnostics('latency-tracking-info-percentiles'),
  diagnostics('acllog-max-len'),
  // Redis has a parameter of this name with another type.
  diagnostics('cluster-slot-stats-enabled', [8, 0], null),
  diagnostics('loglevel'),
  encoding('hash-max-listpack-entries', 'hash-max-ziplist-entries'),
  encoding('hash-max-listpack-value', 'hash-max-ziplist-value'),
  encoding('list-max-listpack-size', 'list-max-ziplist-size'),
  encoding('set-max-intset-entries'),
  encoding('set-max-listpack-entries', undefined, [7, 2]),
  encoding('set-max-listpack-value', undefined, [7, 2]),
  encoding('zset-max-listpack-entries', 'zset-max-ziplist-entries'),
  encoding('zset-max-listpack-value', 'zset-max-ziplist-value'),
].filter((row) => !SECRET_CONFIG_PARAMETERS.has(row.name));

function versionOf(version: string): Version | null {
  const [major, minor] = version.split('.').map(Number);
  return Number.isInteger(major) && Number.isInteger(minor) ? [major, minor] : null;
}

function atLeast(version: string, since: Version): boolean {
  const parsed = versionOf(version);
  if (!parsed) return false;
  return parsed[0] > since[0] || (parsed[0] === since[0] && parsed[1] >= since[1]);
}

export function configServerOf(info: string): ConfigServer | null {
  const server = InfoParser.parse(info).server as Record<string, string> | undefined;
  if (server?.valkey_version) return { type: 'valkey', version: server.valkey_version };
  if (server?.redis_version) return { type: 'redis', version: server.redis_version };
  return null;
}

// One CONFIG GET with several names needs Redis 7.0; every Valkey has it.
export function driftSupported(server: ConfigServer): boolean {
  return server.type === 'valkey' || atLeast(server.version, REDIS_7);
}

export function driftParameterAppliesTo(row: DriftParameter, server: ConfigServer): boolean {
  const since = row[server.type];
  return since !== null && driftSupported(server) && atLeast(server.version, since);
}

// The one name of a pair this server is read and written with.
export function driftNameFor(row: DriftParameter, server: ConfigServer): string {
  if (!row.alias || !row.nameSince) return row.name;
  const since = row.nameSince[server.type];
  return since && atLeast(server.version, since) ? row.name : row.alias;
}

export function driftParameterOf(parameter: string): DriftParameter | null {
  const name = parameter.toLowerCase();
  if (SECRET_CONFIG_PARAMETERS.has(name)) return null;
  return CONFIG_DRIFT_PARAMETERS.find((row) => row.name === name || row.alias === name) ?? null;
}

export function driftParametersFor(server: ConfigServer): DriftParameter[] {
  return CONFIG_DRIFT_PARAMETERS.filter((row) => driftParameterAppliesTo(row, server));
}

export function driftLabelOf(key: string): string {
  const row = driftParameterOf(key);
  return row?.alias ? `${row.name} (${row.alias})` : key;
}

export function sameServer(servers: readonly (ConfigServer | null)[]): ConfigServer | null {
  const [first] = servers;
  if (!first) return null;
  return servers.every((each) => each?.type === first.type && each.version === first.version)
    ? first
    : null;
}

// The value at least two-thirds of the nodes hold, counting primaries and replicas, in a
// cluster of three nodes or more; null when no value has that many, or when none differ.
export function driftMajorityOf(values: readonly string[]): string | null {
  if (values.length < 3) return null;
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  if (counts.size < 2) return null;
  for (const [value, count] of counts) {
    if (count * 3 >= values.length * 2) return value;
  }
  return null;
}

export function configArg(value: string): string {
  return value === '' || /\s/.test(value) ? `"${value}"` : value;
}
