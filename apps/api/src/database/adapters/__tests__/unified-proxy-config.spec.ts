import Valkey from 'iovalkey';
import { UnifiedDatabaseAdapter } from '../unified.adapter';
import { DIFFERS_BETWEEN_NODES, proxyConfigKeys } from '../proxy-config-keys';

jest.mock('iovalkey');

// Settings that differ between the proxy's nodes, so CONFIG GET of them fails.
let probeDiffers = false;
let PER_NODE = new Set(['save', 'maxmemory-policy']);
const NOT_SAME = () => new Error('ERR all responses not same');
// A key whose CONFIG GET fails on a node for another reason.
let brokenKey = '';

function makeAdapter(isProxy: boolean) {
  const asked: string[] = [];
  const pipeline: { config: jest.Mock; exec: jest.Mock } = {
    config: jest.fn((_get: string, key: string) => {
      asked.push(key);
      return pipeline;
    }),
    exec: jest.fn(async () =>
      asked.map((key) =>
        key === brokenKey
          ? [new Error('ERR connection lost'), null]
          : PER_NODE.has(key)
            ? [NOT_SAME(), null]
            : [null, [key, `v-${key}`]],
      ),
    ),
  };
  const client = {
    options: { host: 'localhost', port: 7777 },
    status: 'ready',
    on: jest.fn(),
    connect: jest.fn().mockResolvedValue(undefined),
    quit: jest.fn().mockResolvedValue(undefined),
    disconnect: jest.fn(),
    config: jest.fn(async (_get: string, ...keys: string[]) => {
      if (keys.includes('*') || keys.some((key) => PER_NODE.has(key) || key === brokenKey))
        throw NOT_SAME();
      if (probeDiffers && keys.includes('maxmemory')) throw NOT_SAME();
      // The nodes agree on dir, a setting outside PROXY_CONFIG_KEYS.
      if (keys.length === 1 && keys[0] === '?ir') return ['dir', '/data'];
      return keys.flatMap((key) => [key, `v-${key}`]);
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
    PER_NODE = new Set(['save', 'maxmemory-policy']);
    brokenKey = '';
  });

  it('asks every setting in one CONFIG GET when the nodes agree', async () => {
    PER_NODE = new Set();
    const { client, adapter } = makeAdapter(true);
    await adapter.connect();
    client.config.mockClear();

    const config = await adapter.getConfigValues('*');

    // `*` always differs between nodes (port), then the known settings in one call.
    expect(client.config).toHaveBeenCalledTimes(2);
    expect(client.pipeline).not.toHaveBeenCalled();
    expect(Object.keys(config)).toHaveLength(proxyConfigKeys('*').length);
  });

  it('passes on an error other than the nodes disagreeing', async () => {
    brokenKey = 'hz';
    const { adapter } = makeAdapter(true);
    await adapter.connect();

    await expect(adapter.getConfigValues('*')).rejects.toThrow('connection lost');
  });

  it('reads a glob as it is when the nodes agree on what it matches', async () => {
    const { adapter } = makeAdapter(true);
    await adapter.connect();

    expect(await adapter.getConfigValues('?ir')).toEqual({ dir: '/data' });
  });

  it('fails a single setting that differs between nodes, so callers take it as unknown', async () => {
    const { adapter } = makeAdapter(true);
    await adapter.connect();

    expect(await adapter.getConfigValue('maxmemory')).toBe('v-maxmemory');
    await expect(adapter.getConfigValue('save')).rejects.toThrow('all responses not same');
  });

  it('asks the settings one by one, and reports the ones that differ between nodes', async () => {
    const { adapter } = makeAdapter(true);
    await adapter.connect();

    const config = await adapter.getConfigValues('*');

    expect(config.maxmemory).toBe('v-maxmemory');
    expect(config['slowlog-log-slower-than']).toBe('v-slowlog-log-slower-than');
    expect(config.save).toBe(DIFFERS_BETWEEN_NODES);
    expect(config['maxmemory-policy']).toBe(DIFFERS_BETWEEN_NODES);
    expect(Object.keys(config)).toHaveLength(proxyConfigKeys('*').length);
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
