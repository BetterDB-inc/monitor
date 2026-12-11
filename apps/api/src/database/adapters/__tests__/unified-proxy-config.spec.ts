import Valkey from 'iovalkey';
import { UnifiedDatabaseAdapter } from '../unified.adapter';
import { proxyConfigKeys } from '../proxy-config-keys';

jest.mock('iovalkey');

// Settings that differ between the proxy's nodes, so CONFIG GET of them fails.
const PER_NODE = new Set(['save']);
const NOT_SAME = () => new Error('ERR all responses not same');

function makeAdapter(isProxy: boolean) {
  const asked: string[] = [];
  const pipeline: { config: jest.Mock; exec: jest.Mock } = {
    config: jest.fn((_get: string, key: string) => {
      asked.push(key);
      return pipeline;
    }),
    exec: jest.fn(async () =>
      asked.map((key) => (PER_NODE.has(key) ? [NOT_SAME(), null] : [null, [key, `v-${key}`]])),
    ),
  };
  const client = {
    options: { host: 'localhost', port: 7777 },
    status: 'ready',
    on: jest.fn(),
    connect: jest.fn().mockResolvedValue(undefined),
    quit: jest.fn().mockResolvedValue(undefined),
    disconnect: jest.fn(),
    config: jest.fn(async (_get: string, pattern: string) => {
      if (pattern === '*') throw NOT_SAME();
      return [pattern, '0'];
    }),
    call: jest.fn().mockRejectedValue(new Error('unknown command')),
    pipeline: jest.fn(() => pipeline),
    info: jest.fn(async (section?: string) =>
      section === 'server'
        ? `# Server\r\nvalkey_version:9.1.0\r\n${isProxy ? 'proxy_version:0.1.0\r\n' : ''}`
        : '',
    ),
  };
  jest.mocked(Valkey).mockImplementation(() => client as unknown as Valkey);
  return new UnifiedDatabaseAdapter({ host: 'localhost', port: 7777, username: '', password: '' });
}

describe('CONFIG GET through valkey-proxy', () => {
  it('asks the settings one by one when they differ between nodes, and keeps the ones that agree', async () => {
    const adapter = makeAdapter(true);
    await adapter.connect();

    const config = await adapter.getConfigValues('*');

    expect(config.maxmemory).toBe('v-maxmemory');
    expect(config['slowlog-log-slower-than']).toBe('v-slowlog-log-slower-than');
    expect(config.save).toBeUndefined();
    expect(Object.keys(config)).toHaveLength(proxyConfigKeys('*').length - 1);
  });

  it('passes the error on for a server', async () => {
    const adapter = makeAdapter(false);
    await adapter.connect();

    await expect(adapter.getConfigValues('*')).rejects.toThrow('all responses not same');
  });

  it('matches CONFIG GET globs', () => {
    expect(proxyConfigKeys('maxmemory*')).toEqual([
      'maxmemory',
      'maxmemory-clients',
      'maxmemory-policy',
      'maxmemory-samples',
    ]);
    expect(proxyConfigKeys('slowlog-???-len')).toEqual(['slowlog-max-len']);
    expect(proxyConfigKeys('port')).toEqual([]);
  });
});
