import Valkey from 'iovalkey';
import type { Command } from 'iovalkey';
import { migrateKey } from '../execution/type-handlers';

/**
 * A cluster client routes a command by the key iovalkey extracts from it. It looks
 * the command name up in a lowercase table without lowercasing it, so an uppercase
 * `call('RPUSH', key, …)` names no key and goes to a random master, landing only
 * after a MOVED redirect. These tests run the real handlers against a client that
 * records the iovalkey Commands it would send, and check every target write names
 * the key it writes.
 */

const SOURCE_TTL = 60_000;

function recordingTarget() {
  const client = new Valkey({ lazyConnect: true, enableOfflineQueue: false });
  const sent: Command[] = [];
  const reply = (cmd: Command): unknown => {
    switch (cmd.name.toLowerCase()) {
      case 'exists': return 1;
      case 'llen': return 2;
      case 'eval': return 'OK';
      default: return 'OK';
    }
  };
  // Single commands.
  jest.spyOn(client, 'sendCommand').mockImplementation((cmd: Command) => {
    sent.push(cmd);
    cmd.resolve(reply(cmd) as never);
    return cmd.promise as never;
  });
  // Pipelines: record what was queued instead of writing to a socket.
  const realPipeline = client.pipeline.bind(client);
  jest.spyOn(client, 'pipeline').mockImplementation((...args: never[]) => {
    const p = realPipeline(...args);
    p.exec = async () => {
      const queued = (p as unknown as { _queue: Command[] })._queue;
      sent.push(...queued);
      return queued.map(c => [null, reply(c)]) as never;
    };
    return p;
  });
  return { client, sent };
}

function source(type: string) {
  const items = [Buffer.from('a'), Buffer.from('b')];
  return {
    pttl: jest.fn().mockResolvedValue(SOURCE_TTL),
    llen: jest.fn().mockResolvedValue(2),
    scard: jest.fn().mockResolvedValue(2),
    zcard: jest.fn().mockResolvedValue(1),
    lrangeBuffer: jest.fn().mockResolvedValue(items),
    smembersBuffer: jest.fn().mockResolvedValue(items),
    callBuffer: jest.fn((cmd: string) => {
      if (cmd === 'ZRANGE') return Promise.resolve([Buffer.from('m'), Buffer.from('1')]);
      if (cmd === 'XRANGE') return Promise.resolve([[Buffer.from('1-0'), [Buffer.from('f'), Buffer.from('v')]]]);
      return Promise.resolve(null);
    }),
    call: jest.fn((cmd: string, sub?: string) => {
      if (cmd === 'XINFO' && sub === 'STREAM') {
        return Promise.resolve(['length', 1, 'last-generated-id', '1-0', 'entries-added', 1, 'max-deleted-entry-id', '0-0']);
      }
      if (cmd === 'XINFO' && sub === 'GROUPS') {
        return Promise.resolve([['name', 'g', 'consumers', 1, 'pending', 0, 'last-delivered-id', '1-0', 'entries-read', 1]]);
      }
      if (cmd === 'XINFO' && sub === 'CONSUMERS') return Promise.resolve([['name', 'c', 'pending', 0, 'idle', 1]]);
      return Promise.resolve([]);
    }),
    type,
  } as never;
}

describe('type-handlers / target writes name their key for cluster routing', () => {
  it.each(['list', 'set', 'zset', 'stream'])('every %s write names the key it writes', async type => {
    const { client, sent } = recordingTarget();

    const result = await migrateKey(source(type), client, `${type}:{t}`, type);

    expect(result).toMatchObject({ ok: true });
    // EXISTS only routes; XGROUP names no key and is checked in the test below.
    const writes = sent.filter(c => !['exists', 'xgroup'].includes(c.name.toLowerCase()));
    expect(writes.length).toBeGreaterThan(1);
    for (const cmd of writes) {
      // Every write lands on the temp key or the final key, both in slot {t}.
      expect({ cmd: cmd.name, keys: cmd.getKeys().map(String) }).toEqual({
        cmd: cmd.name,
        keys: expect.arrayContaining([expect.stringContaining('{t}')]),
      });
    }
    client.disconnect();
  });

  it('routes the stream consumer-group commands (XGROUP names no key) behind EXISTS on the same key', async () => {
    const { client, sent } = recordingTarget();

    await migrateKey(source('stream'), client, 'jobs:{t}', 'stream');

    const xgroup = sent.findIndex(c => c.name.toLowerCase() === 'xgroup');
    expect(xgroup).toBeGreaterThan(0);
    // iovalkey cannot extract XGROUP's key, so it rides a pipeline whose EXISTS sets the slot.
    expect(sent[xgroup].getKeys()).toEqual([]);
    expect(sent[xgroup - 1].name).toBe('exists');
    expect(sent[xgroup - 1].getKeys().map(String)).toEqual([sent[xgroup].args[1].toString()]);
    client.disconnect();
  });
});
