import Valkey from 'iovalkey';
import { UnifiedDatabaseAdapter } from '../unified.adapter';

jest.mock('iovalkey');

const SHARD_INFO = [
  '# Server',
  'proxy_version:0.1.0',
  'run_id:proxyrun',
  '# Errorstats',
  'shard0:addr=127.0.0.1:7001,node_id=aaa,status=ok',
  '# Proxy',
  'info_shards_failed:0',
  '',
].join('\r\n');

function makeAdapter(infoText = SHARD_INFO) {
  const client = {
    options: { host: 'localhost', port: 7777 },
    status: 'ready',
    on: jest.fn(),
    connect: jest.fn().mockResolvedValue(undefined),
    quit: jest.fn().mockResolvedValue(undefined),
    disconnect: jest.fn(),
    config: jest.fn(async (_get: string, key: string) => [key, '0']),
    call: jest.fn(async (command: string) => {
      if (command === 'INFO') return infoText;
      throw new Error('unknown command');
    }),
    info: jest.fn(async (section?: string) =>
      section === 'server' ? '# Server\r\nvalkey_version:9.1.0\r\nproxy_version:0.1.0\r\n' : '',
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

describe('INFO server through valkey-proxy', () => {
  it("asks for a per-shard section too, for the shards' node ids, and leaves it out", async () => {
    const { client, adapter } = makeAdapter();
    await adapter.connect();

    const info = await adapter.getInfo(['server']);

    expect(client.call).toHaveBeenCalledWith('INFO', 'server', 'proxy', 'errorstats');
    expect(Object.keys(info)).toEqual(['server']);
    const server = info.server as Record<string, string>;
    expect(server.proxy_run_id).toBe('proxyrun');
    expect(server.run_id).not.toBe('proxyrun');
  });

  it("keeps the proxy's run id when a shard is down", async () => {
    const { adapter } = makeAdapter(
      SHARD_INFO.replace('status=ok', 'status=error').replace(
        'info_shards_failed:0',
        'info_shards_failed:1',
      ),
    );
    await adapter.connect();

    const info = await adapter.getInfo(['server']);

    expect(info.server).toEqual(
      expect.objectContaining({ run_id: 'proxyrun', proxy_run_id: 'proxyrun' }),
    );
  });

  it('still fails a per-shard section when a shard is down', async () => {
    const { adapter } = makeAdapter(
      SHARD_INFO.replace('info_shards_failed:0', 'info_shards_failed:1'),
    );
    await adapter.connect();

    await expect(adapter.getInfo(['server', 'errorstats'])).rejects.toThrow('1 shard(s)');
  });

  it('asks for nothing extra when a per-shard section is already asked', async () => {
    const { client, adapter } = makeAdapter();
    await adapter.connect();

    await adapter.getInfo(['server', 'stats']);

    expect(client.call).toHaveBeenCalledWith('INFO', 'server', 'stats', 'proxy');
  });
});
