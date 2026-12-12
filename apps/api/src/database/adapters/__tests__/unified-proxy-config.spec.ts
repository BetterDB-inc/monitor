import Valkey from 'iovalkey';
import { UnifiedDatabaseAdapter } from '../unified.adapter';
import { DIFFERS_BETWEEN_NODES, proxyConfigKeys } from '../proxy-config-keys';

jest.mock('iovalkey');

// Settings that differ between the proxy's nodes, so CONFIG GET of them fails.
let probeDiffers = false;
const PER_NODE = new Set(['save', 'maxmemory-policy']);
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
      if (pattern === '*' || PER_NODE.has(pattern) || (probeDiffers && pattern === 'maxmemory'))
        throw NOT_SAME();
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
  return {
    client,
    adapter: new UnifiedDatabaseAdapter({
      host: 'localhost',
      port: 7777,
      username: '',
      password: '',
    }),
  };
}

describe('CONFIG GET through valkey-proxy', () => {
  beforeEach(() => {
    probeDiffers = false;
  });

  it('asks the settings one by one, and reports the ones that differ between nodes', async () => {
    const { client, adapter } = makeAdapter(true);
    await adapter.connect();

    const config = await adapter.getConfigValues('*');

    expect(config.maxmemory).toBe('v-maxmemory');
    expect(config['slowlog-log-slower-than']).toBe('v-slowlog-log-slower-than');
    expect(config.save).toBe(DIFFERS_BETWEEN_NODES);
    expect(config['maxmemory-policy']).toBe(DIFFERS_BETWEEN_NODES);
    expect(Object.keys(config)).toHaveLength(proxyConfigKeys('*').length);
    expect(client.config).not.toHaveBeenCalledWith('GET', '*');
  });

  it('reports CONFIG as available when maxmemory differs between nodes', async () => {
    probeDiffers = true;
    const { adapter } = makeAdapter(true);
    await adapter.connect();

    expect(adapter.getCapabilities().hasConfig).toBe(true);
  });

  it('passes the error on for a server', async () => {
    const { adapter } = makeAdapter(false);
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
    expect(proxyConfigKeys('MAXMEMORY-[cp]*')).toEqual(['maxmemory-clients', 'maxmemory-policy']);
    expect(proxyConfigKeys('slowlog-???-len')).toEqual(['slowlog-max-len']);
    expect(proxyConfigKeys('port')).toEqual([]);
  });
});
