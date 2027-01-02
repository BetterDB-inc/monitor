import { Logger } from '@nestjs/common';
import { DiscoveryReaderService } from '../discovery-reader.service';
import type { ConnectionRegistry } from '../../connections/connection-registry.service';
import { NodeReadError, type AiKeyRouter } from '../ai-key-router.service';

type CallFn = (cmd: string, args: string[]) => Promise<unknown> | unknown;

function makeRegistry(call: CallFn): ConnectionRegistry {
  return {
    get: jest.fn(() => ({ call })),
  } as unknown as ConnectionRegistry;
}

// One client for the connection, as the real registry gives.
function makeStableRegistry(call: CallFn): ConnectionRegistry {
  const client = { call };
  return { get: () => client } as unknown as ConnectionRegistry;
}

// Outside cluster mode the router hands the connection's own client back.
function makeKeys(ownedBySeed = false): AiKeyRouter {
  return {
    ownedBySeed: jest.fn(() => ownedBySeed),
    readerFor: jest.fn((_id: string | undefined, client: unknown) => client),
    registryOwner: jest.fn((id: string | undefined) => id ?? null),
    databaseOf: jest.fn(() => 0),
  } as unknown as AiKeyRouter;
}

// A connection reading its own registry.
const ON_C1 = { connectionId: 'c1', owner: 'c1', database: 0 };

const loggerOf = (svc: DiscoveryReaderService) => (svc as unknown as { logger: Logger }).logger;

function marker(overrides: Record<string, unknown>): string {
  return JSON.stringify({
    type: 'agent_cache',
    prefix: 'app',
    version: '0.1.0',
    protocol_version: 1,
    ...overrides,
  });
}

describe('DiscoveryReaderService.discover', () => {
  it('returns every known kind with heartbeat liveness', async () => {
    const registryReply = [
      'app', marker({ type: 'agent_cache', prefix: 'app', stats_key: 'app:__stats' }),
      'app_sc', marker({ type: 'semantic_cache', prefix: 'app_sc', index_name: 'app_sc:idx' }),
      'app:mem', marker({ type: 'agent_memory', prefix: 'app', index_name: 'app:mem:idx' }),
      'docs', marker({ type: 'retrieval', prefix: 'docs', index_name: 'docs:idx' }),
    ];
    const call: CallFn = (cmd, args) => {
      if (cmd === 'HGETALL') return registryReply;
      if (cmd === 'GET') {
        // app_sc has no live heartbeat; everything else does.
        return args[0] === '__betterdb:heartbeat:app_sc' ? null : '2026-07-10T00:00:00.000Z';
      }
      return null;
    };
    const svc = new DiscoveryReaderService(makeRegistry(call), makeKeys());

    const instances = await svc.discover('c1');

    expect(instances).toHaveLength(4);
    const byField = Object.fromEntries(instances.map((i) => [i.field, i]));
    expect(byField['app'].kind).toBe('agent_cache');
    expect(byField['app'].alive).toBe(true);
    expect(byField['app'].lastHeartbeat).toBe('2026-07-10T00:00:00.000Z');
    expect(byField['app:mem'].kind).toBe('agent_memory');
    expect(byField['app:mem'].name).toBe('app');
    expect(byField['app:mem'].indexName).toBe('app:mem:idx');
    expect(byField['app'].heartbeat).toBe('alive');
    expect(byField['app_sc'].alive).toBe(false);
    expect(byField['app_sc'].heartbeat).toBe('expired');
    expect(byField['app_sc'].heartbeatUnread).toBeUndefined();
    expect(byField['app_sc'].lastHeartbeat).toBeUndefined();
  });

  describe('a heartbeat it could not read', () => {
    const denied = Object.assign(new Error("NOPERM no permissions to access the 'GET' command"), {
      name: 'ReplyError',
    });

    // A registry with one instance, whose heartbeat answers what `heartbeat` gives.
    function setup() {
      let heartbeat: () => unknown = () => '2026-12-30T00:00:00.000Z';
      const client = {
        call: jest.fn(async (cmd: string) =>
          cmd === 'HGETALL' ? ['app', marker({ prefix: 'app' })] : heartbeat(),
        ),
      };
      const svc = new DiscoveryReaderService({} as ConnectionRegistry, makeKeys());
      const log = jest.spyOn(loggerOf(svc), 'log').mockImplementation(() => undefined);
      const read = async (next: () => unknown) => {
        heartbeat = next;
        const [instance] = await svc.discoverWithClient(client as never, ON_C1);
        return instance;
      };
      return { read, log };
    }

    it('is unknown, not expired, with the reason, on a node that cannot be reached', async () => {
      const { read } = setup();

      const instance = await read(() => {
        throw new NodeReadError('10.0.0.3:6379', false, new Error('connect ECONNREFUSED'));
      });

      expect(instance.heartbeat).toBe('unknown');
      expect(instance.alive).toBe(false);
      expect(instance.heartbeatUnread).toBe(
        'it is on cluster node 10.0.0.3:6379, which this connection cannot reach (connect ECONNREFUSED)',
      );
    });

    it.each([
      ['a redirect it could not follow', new Error('MOVED 4719 10.0.0.9:6379'), 'it is on a cluster node this connection could not read (MOVED 4719 10.0.0.9:6379)'],
      ['a denied read', denied, "the read on this connection's own node failed (NOPERM no permissions to access the 'GET' command)"],
      ['a denied read on another node', new NodeReadError('10.0.0.3:6379', true, denied), "it is on cluster node 10.0.0.3:6379, which denied the read (NOPERM no permissions to access the 'GET' command)"],
      ['a timeout on its own node', new Error('Command timed out'), "the read on this connection's own node failed (Command timed out)"],
      ['a timeout on another node', new NodeReadError('10.0.0.3:6379', false, new Error('Command timed out')), 'it is on cluster node 10.0.0.3:6379, which did not answer in time (Command timed out)'],
      ['an error another node answered', new NodeReadError('10.0.0.3:6379', true, Object.assign(new Error('LOADING Valkey is loading the dataset in memory'), { name: 'ReplyError' })), 'it is on cluster node 10.0.0.3:6379, which answered: LOADING Valkey is loading the dataset in memory'],
      ['its own connection closing', new Error('Connection is closed.'), "the read on this connection's own node failed (Connection is closed)"],
    ])('is unknown after %s', async (_name, err, reason) => {
      const { read } = setup();

      const instance = await read(() => {
        throw err;
      });

      expect(instance.heartbeat).toBe('unknown');
      expect(instance.heartbeatUnread).toBe(reason);
    });

    it('keeps the last heartbeat it read apart from lastHeartbeat, until one is read as expired', async () => {
      const { read } = setup();
      const down = () => {
        throw new Error('Command timed out');
      };

      expect((await read(down)).lastSeenHeartbeat).toBeUndefined();
      const alive = await read(() => '2026-12-30T00:00:00.000Z');
      expect(alive.heartbeat).toBe('alive');
      expect(alive.lastSeenHeartbeat).toBeUndefined();
      const unknown = await read(down);
      expect(unknown.heartbeat).toBe('unknown');
      // lastHeartbeat keeps meaning a heartbeat that is there now.
      expect(unknown.lastHeartbeat).toBeUndefined();
      expect(unknown.lastSeenHeartbeat).toBe('2026-12-30T00:00:00.000Z');
      expect((await read(() => null)).heartbeat).toBe('expired');
      expect((await read(down)).lastSeenHeartbeat).toBeUndefined();
    });

    it('logs each cause once while it stays unread, and again after a read', async () => {
      const { read, log } = setup();
      const unreachable = () => {
        throw new NodeReadError('10.0.0.3:6379', false, new Error(`next try in ${log.mock.calls.length}s`));
      };

      await read(unreachable);
      await read(unreachable);
      await read(() => {
        throw denied;
      });
      await read(() => '2026-12-30T00:00:00.000Z');
      await read(unreachable);

      expect(log.mock.calls.map(([line]) => line)).toEqual([
        'Heartbeat of AI instance app could not be read: it is on cluster node 10.0.0.3:6379, which this connection cannot reach (next try in 0s); its liveness is unknown, which is not the same as expired',
        "Heartbeat of AI instance app could not be read: the read on this connection's own node failed (NOPERM no permissions to access the 'GET' command); its liveness is unknown, which is not the same as expired",
        'Heartbeat of AI instance app could not be read: it is on cluster node 10.0.0.3:6379, which this connection cannot reach (next try in 2s); its liveness is unknown, which is not the same as expired',
      ]);
    });

    it('logs a cause it logged once only again after a read, when causes alternate', async () => {
      const { read, log } = setup();
      const unreachable = () => {
        throw new NodeReadError('10.0.0.3:6379', false, new Error('connect ECONNREFUSED'));
      };
      const refused = () => {
        throw denied;
      };

      for (const next of [unreachable, refused, unreachable, refused]) await read(next);

      expect(log).toHaveBeenCalledTimes(2);
    });

    it('logs heartbeats on nodes it cannot read at all once for the registry', async () => {
      const fields = ['a', 'b', 'c'];
      let redirect = true;
      const client = {
        call: jest.fn(async (cmd: string) => {
          if (cmd === 'HGETALL') return fields.flatMap((f) => [f, marker({ prefix: f })]);
          if (redirect) throw new Error('MOVED 4719 10.0.0.9:6379');
          return '2026-12-30T00:00:00.000Z';
        }),
      };
      const svc = new DiscoveryReaderService({} as ConnectionRegistry, makeKeys());
      const log = jest.spyOn(loggerOf(svc), 'log').mockImplementation(() => undefined);

      await svc.discoverWithClient(client as never, ON_C1);
      await svc.discoverWithClient(client as never, ON_C1);
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0][0]).toContain('the first is a:');

      redirect = false;
      await svc.discoverWithClient(client as never, ON_C1);
      redirect = true;
      await svc.discoverWithClient(client as never, ON_C1);
      expect(log).toHaveBeenCalledTimes(2);
    });

    it("keeps the last heartbeat for the registry's connection across readers, until it is forgotten", async () => {
      let up = true;
      const call = async (cmd: string) => {
        if (cmd === 'HGETALL') return ['app', marker({ prefix: 'app' })];
        if (up) return '2026-12-30T00:00:00.000Z';
        throw new NodeReadError('10.0.0.3:6379', false, new Error('connect ECONNREFUSED'));
      };
      const svc = new DiscoveryReaderService({} as ConnectionRegistry, makeKeys());
      jest.spyOn(loggerOf(svc), 'log').mockImplementation(() => undefined);

      // The seed reads it; then, the seed gone, a member reads with its own reader.
      await svc.discoverWithClient({ call } as never, { connectionId: 'seed', owner: 'seed', database: 0 });
      up = false;
      const [member] = await svc.discoverWithClient({ call } as never, {
        connectionId: 'member',
        owner: 'seed',
        database: 0,
      });
      expect(member.heartbeat).toBe('unknown');
      expect(member.lastSeenHeartbeat).toBe('2026-12-30T00:00:00.000Z');

      svc.forget('seed');
      const [after] = await svc.discoverWithClient({ call } as never, {
        connectionId: 'member',
        owner: 'seed',
        database: 0,
      });
      expect(after.lastSeenHeartbeat).toBeUndefined();
    });

    it('logs for each member reading its seed\'s registry, without one making it news to another', async () => {
      // Each member reads the heartbeat on its own node only.
      const reader = (own: boolean) => ({
        call: async (cmd: string) => {
          if (cmd === 'HGETALL') return ['app', marker({ prefix: 'app' })];
          if (own) return '2026-12-30T00:00:00.000Z';
          throw new NodeReadError('10.0.0.3:6379', false, new Error('connect ECONNREFUSED'));
        },
      });
      const svc = new DiscoveryReaderService({} as ConnectionRegistry, makeKeys());
      const log = jest.spyOn(loggerOf(svc), 'log').mockImplementation(() => undefined);

      for (let tick = 0; tick < 3; tick++) {
        await svc.discoverWithClient(reader(true) as never, { connectionId: 'm1', owner: 'seed', database: 0 });
        await svc.discoverWithClient(reader(false) as never, { connectionId: 'm2', owner: 'seed', database: 0 });
      }

      expect(log).toHaveBeenCalledTimes(1);
    });

    it('does not log again what it logged when its seed reconnects without reading the heartbeat', async () => {
      const call = async (cmd: string) => {
        if (cmd === 'HGETALL') return ['app', marker({ prefix: 'app' })];
        throw new NodeReadError('10.0.0.3:6379', false, new Error('connect ECONNREFUSED'));
      };
      const keys = makeKeys();
      (keys.registryOwner as jest.Mock).mockImplementation((id: string) => (id === 'member' ? 'seed' : id));
      const svc = new DiscoveryReaderService({} as ConnectionRegistry, keys);
      const log = jest.spyOn(loggerOf(svc), 'log').mockImplementation(() => undefined);
      const member = { connectionId: 'member', owner: 'seed', database: 0 };

      // The seed keeps reconnecting, and cannot read the heartbeat either.
      for (let flap = 0; flap < 3; flap++) {
        await svc.discoverWithClient({ call } as never, member);
        svc.idle('member');
        await svc.discoverWithClient({ call } as never, { connectionId: 'seed', owner: 'seed', database: 0 });
      }

      // Once for the member and once for the seed, each logging for itself.
      expect(log).toHaveBeenCalledTimes(2);
    });

    it("drops a member's own last heartbeats once it reads its seed's registry", async () => {
      let up = true;
      const call = async (cmd: string) => {
        if (cmd === 'HGETALL') return ['app', marker({ prefix: 'app' })];
        if (up) return '2026-12-30T00:00:00.000Z';
        throw new NodeReadError('10.0.0.3:6379', false, new Error('connect ECONNREFUSED'));
      };
      const svc = new DiscoveryReaderService({} as ConnectionRegistry, makeKeys());
      jest.spyOn(loggerOf(svc), 'log').mockImplementation(() => undefined);

      await svc.discoverWithClient({ call } as never, { connectionId: 'member', owner: 'member', database: 0 });
      await svc.discoverWithClient({ call } as never, { connectionId: 'member', owner: 'seed', database: 0 });
      up = false;

      const [instance] = await svc.discoverWithClient({ call } as never, {
        connectionId: 'member',
        owner: 'member',
        database: 0,
      });
      expect(instance.lastSeenHeartbeat).toBeUndefined();
    });

    it('keeps the last heartbeats of a member in another database than its seed while the seed is read', async () => {
      let up = true;
      const call = async (cmd: string) => {
        if (cmd === 'HGETALL') return ['app', marker({ prefix: 'app' })];
        if (up) return '2026-12-30T00:00:00.000Z';
        throw new NodeReadError('10.0.0.3:6379', false, new Error('connect ECONNREFUSED'));
      };
      // Its registry is its own: no one reads it while the seed, which reads
      // for it, is connected.
      const svc = new DiscoveryReaderService({} as ConnectionRegistry, makeKeys(true));
      jest.spyOn(loggerOf(svc), 'log').mockImplementation(() => undefined);
      const own = { connectionId: 'member', owner: 'member', database: 0 };

      await svc.discoverWithClient({ call } as never, own);
      svc.idle('member');
      up = false;

      const [instance] = await svc.discoverWithClient({ call } as never, own);
      expect(instance.lastSeenHeartbeat).toBe('2026-12-30T00:00:00.000Z');
    });

    it('logs a heartbeat it cannot read once until it reads it itself, whoever else reads it', async () => {
      let readers = new Set<string>();
      const call = (id: string) => async (cmd: string) => {
        if (cmd === 'HGETALL') return ['app', marker({ prefix: 'app' })];
        if (readers.has(id)) return '2026-12-30T00:00:00.000Z';
        throw new NodeReadError('10.0.0.3:6379', false, new Error('connect ECONNREFUSED'));
      };
      const svc = new DiscoveryReaderService({} as ConnectionRegistry, makeKeys());
      const log = jest.spyOn(loggerOf(svc), 'log').mockImplementation(() => undefined);
      const as = (connectionId: string) =>
        svc.discoverWithClient({ call: call(connectionId) } as never, {
          connectionId,
          owner: 'seed',
          database: 0,
        });

      await as('member');
      // The seed and another member read it; the member idles and fails again.
      readers = new Set(['seed', 'other']);
      await as('seed');
      await as('other');
      svc.idle('member');
      await as('member');
      expect(log).toHaveBeenCalledTimes(1);

      // Once it read it itself, a failure is news again.
      readers = new Set(['member']);
      await as('member');
      readers = new Set();
      await as('member');
      expect(log).toHaveBeenCalledTimes(2);
    });

    it('logs a timeout and an unreachable node as one kind, and each other error once', async () => {
      const { read, log } = setup();
      const fail = (err: Error) => () => {
        throw err;
      };
      const answered = (message: string) =>
        new NodeReadError('10.0.0.3:6379', true, Object.assign(new Error(message), { name: 'ReplyError' }));

      for (const next of [
        fail(new NodeReadError('10.0.0.3:6379', false, new Error('Command timed out'))),
        fail(new NodeReadError('10.0.0.3:6379', false, new Error('connect ECONNREFUSED'))),
      ]) {
        await read(next);
      }
      expect(log).toHaveBeenCalledTimes(1);

      await read(fail(answered('LOADING Valkey is loading the dataset in memory')));
      await read(fail(answered('CLUSTERDOWN The cluster is down')));
      expect(log).toHaveBeenCalledTimes(3);

      await read(fail(new Error('Connection is closed.')));
      await read(fail(new Error("Stream isn't writeable and enableOfflineQueue options is false")));
      expect(log).toHaveBeenCalledTimes(5);
    });

    it('says a node that answered with an error about timing out answered', async () => {
      const { read } = setup();

      const instance = await read(() => {
        throw new NodeReadError(
          '10.0.0.3:6379',
          true,
          Object.assign(new Error('BUSYKEY script timed out'), { name: 'ReplyError' }),
        );
      });

      expect(instance.heartbeatUnread).toBe('it is on cluster node 10.0.0.3:6379, which answered: BUSYKEY script timed out');
    });

    it('logs two heartbeats that cannot be read for the same cause once each', async () => {
      const svc = new DiscoveryReaderService({} as ConnectionRegistry, makeKeys());
      const log = jest.spyOn(loggerOf(svc), 'log').mockImplementation(() => undefined);
      const call = async (cmd: string) => {
        if (cmd === 'HGETALL') return ['a', marker({ prefix: 'a' }), 'b', marker({ prefix: 'b' })];
        throw new NodeReadError('10.0.0.3:6379', false, new Error('connect ECONNREFUSED'));
      };

      await svc.discoverWithClient({ call } as never, ON_C1);
      await svc.discoverWithClient({ call } as never, ON_C1);

      expect(log.mock.calls.map(([line]) => String(line).split(' could not')[0])).toEqual([
        'Heartbeat of AI instance a',
        'Heartbeat of AI instance b',
      ]);
    });

    it('logs again after a read that found the heartbeat expired', async () => {
      const { read, log } = setup();
      const down = () => {
        throw new NodeReadError('10.0.0.3:6379', false, new Error('connect ECONNREFUSED'));
      };

      await read(down);
      await read(() => null);
      await read(down);

      expect(log).toHaveBeenCalledTimes(2);
    });

    it('logs heartbeats on nodes it cannot read once, also with others it reads on its own node', async () => {
      const svc = new DiscoveryReaderService({} as ConnectionRegistry, makeKeys());
      const log = jest.spyOn(loggerOf(svc), 'log').mockImplementation(() => undefined);
      // Through an agent: `a` is on another node, `b` on the one it is attached to.
      const call = async (cmd: string, args: string[]) => {
        if (cmd === 'HGETALL') return ['a', marker({ prefix: 'a' }), 'b', marker({ prefix: 'b' })];
        if (args[0].endsWith(':a')) throw new Error('MOVED 4719 10.0.0.9:6379');
        return '2026-12-30T00:00:00.000Z';
      };

      for (let pass = 0; pass < 3; pass++) await svc.discoverWithClient({ call } as never, ON_C1);

      expect(log).toHaveBeenCalledTimes(1);
    });

    it('drops the last heartbeats a member kept of its own once it goes idle under its seed', async () => {
      let up = true;
      const call = async (cmd: string) => {
        if (cmd === 'HGETALL') return ['app', marker({ prefix: 'app' })];
        if (up) return '2026-12-30T00:00:00.000Z';
        throw new NodeReadError('10.0.0.3:6379', false, new Error('connect ECONNREFUSED'));
      };
      const keys = makeKeys(true);
      const svc = new DiscoveryReaderService({} as ConnectionRegistry, keys);
      jest.spyOn(loggerOf(svc), 'log').mockImplementation(() => undefined);
      const own = { connectionId: 'member', owner: 'member', database: 0 };

      // It read its own registry; now it reads its seed's database, and its seed reads for it.
      await svc.discoverWithClient({ call } as never, own);
      (keys.registryOwner as jest.Mock).mockReturnValue('seed');
      svc.idle('member');

      // Back on its own registry later: nothing old comes back.
      (keys.registryOwner as jest.Mock).mockImplementation((id: string) => id);
      up = false;
      const [instance] = await svc.discoverWithClient({ call } as never, own);
      expect(instance.lastSeenHeartbeat).toBeUndefined();
    });

    it('logs again what it logged once a connection is forgotten', async () => {
      const svc = new DiscoveryReaderService({} as ConnectionRegistry, makeKeys());
      const log = jest.spyOn(loggerOf(svc), 'log').mockImplementation(() => undefined);
      const call = async (cmd: string) => {
        if (cmd === 'HGETALL') return ['app', marker({ prefix: 'app' })];
        throw new NodeReadError('10.0.0.3:6379', false, new Error('connect ECONNREFUSED'));
      };

      await svc.discoverWithClient({ call } as never, ON_C1);
      svc.forget('c1');
      await svc.discoverWithClient({ call } as never, ON_C1);

      expect(log).toHaveBeenCalledTimes(2);
    });

    it('keeps no last heartbeat read in another database than the one read now', async () => {
      let up = true;
      const call = async (cmd: string) => {
        if (cmd === 'HGETALL') return ['app', marker({ prefix: 'app' })];
        if (up) return '2026-12-30T00:00:00.000Z';
        throw new NodeReadError('10.0.0.3:6379', false, new Error('connect ECONNREFUSED'));
      };
      const svc = new DiscoveryReaderService({} as ConnectionRegistry, makeKeys());
      jest.spyOn(loggerOf(svc), 'log').mockImplementation(() => undefined);

      await svc.discoverWithClient({ call } as never, { connectionId: 'seed', owner: 'seed', database: 3 });
      up = false;
      const [instance] = await svc.discoverWithClient({ call } as never, {
        connectionId: 'seed',
        owner: 'seed',
        database: 0,
      });

      expect(instance.lastSeenHeartbeat).toBeUndefined();
    });

    it('keeps what it reads in the database it reads now', async () => {
      let up = true;
      const call = async (cmd: string) => {
        if (cmd === 'HGETALL') return ['app', marker({ prefix: 'app' })];
        if (up) return '2026-12-30T00:00:00.000Z';
        throw new NodeReadError('10.0.0.3:6379', false, new Error('connect ECONNREFUSED'));
      };
      const svc = new DiscoveryReaderService({} as ConnectionRegistry, makeKeys());
      jest.spyOn(loggerOf(svc), 'log').mockImplementation(() => undefined);
      const inDb = (database: number) => ({ connectionId: 'seed', owner: 'seed', database });

      await svc.discoverWithClient({ call } as never, inDb(3));
      await svc.discoverWithClient({ call } as never, inDb(0));
      up = false;
      const [instance] = await svc.discoverWithClient({ call } as never, inDb(0));

      expect(instance.lastSeenHeartbeat).toBe('2026-12-30T00:00:00.000Z');
    });

    it('reads with the default connection for an empty connection id', async () => {
      const keys = makeKeys();
      const registry = { get: jest.fn(() => ({ call: async () => [] })), getDefaultId: () => 'c1' };
      const svc = new DiscoveryReaderService(registry as unknown as ConnectionRegistry, keys);
      const spy = jest.spyOn(svc, 'discoverWithClient');

      await svc.discover('');

      expect(spy).toHaveBeenCalledWith(expect.anything(), { connectionId: 'c1', owner: 'c1', database: 0 });
    });

    it("reads with the memory of the connection whose registry it is", async () => {
      const keys = makeKeys();
      (keys.registryOwner as jest.Mock).mockReturnValue('seed');
      (keys.databaseOf as jest.Mock).mockReturnValue(3);
      const svc = new DiscoveryReaderService(
        makeRegistry(async (cmd) => (cmd === 'HGETALL' ? [] : null)),
        keys,
      );
      const spy = jest.spyOn(svc, 'discoverWithClient');

      await svc.discover('member');

      expect(keys.registryOwner).toHaveBeenCalledWith('member');
      expect(keys.databaseOf).toHaveBeenCalledWith('member');
      expect(spy).toHaveBeenCalledWith(expect.anything(), { connectionId: 'member', owner: 'seed', database: 3 });
    });
  });

  it('skips malformed markers and unknown types', async () => {
    const reply = [
      'good', marker({ type: 'semantic_cache', prefix: 'good' }),
      'notjson', 'this is not json',
      'wrongtype', JSON.stringify({ type: 'some_other_thing', prefix: 'x' }),
      'nofields', JSON.stringify({ version: '1' }),
    ];
    const call: CallFn = (cmd) => (cmd === 'HGETALL' ? reply : 'ts');
    const svc = new DiscoveryReaderService(makeRegistry(call), makeKeys());

    const instances = await svc.discover('c1');

    expect(instances).toHaveLength(1);
    expect(instances[0].field).toBe('good');
    expect(instances[0].kind).toBe('semantic_cache');
  });

  it('parses an object-shaped HGETALL reply', async () => {
    const reply = { app: marker({ type: 'agent_cache', prefix: 'app' }) };
    const call: CallFn = (cmd) => (cmd === 'HGETALL' ? reply : 'ts');
    const svc = new DiscoveryReaderService(makeRegistry(call), makeKeys());

    const instances = await svc.discover('c1');

    expect(instances).toHaveLength(1);
    expect(instances[0].kind).toBe('agent_cache');
    expect(instances[0].alive).toBe(true);
  });

  it('returns [] when the registry read fails', async () => {
    const call: CallFn = (cmd) => {
      if (cmd === 'HGETALL') throw new Error('WRONGTYPE');
      return null;
    };
    const svc = new DiscoveryReaderService(makeRegistry(call), makeKeys());

    await expect(svc.discover('c1')).resolves.toEqual([]);
  });

  it('notes a redirect it could not follow once, apart from an empty registry', async () => {
    const client = {
      call: jest.fn().mockRejectedValue(new Error('MOVED 8209 10.244.2.3:6379')),
    };
    const svc = new DiscoveryReaderService({} as ConnectionRegistry, makeKeys());
    const log = jest.spyOn((svc as unknown as { logger: Logger }).logger, 'log').mockImplementation(() => undefined);
    const warn = jest.spyOn((svc as unknown as { logger: Logger }).logger, 'warn').mockImplementation(() => undefined);

    await expect(svc.discoverWithClient(client as never, ON_C1)).resolves.toEqual([]);
    await expect(svc.discoverWithClient(client as never, ON_C1)).resolves.toEqual([]);

    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain('not the same as none being registered');
    expect(warn).not.toHaveBeenCalled();
  });

  it('notes each cause of a registry it could not read on its node once', async () => {
    const reply = Object.assign(new Error("NOPERM no permissions to run the 'hgetall' command"), {
      name: 'ReplyError',
    });
    const failures = [
      new NodeReadError('10.0.0.2:6379', false, new Error('next try in 20s')),
      new NodeReadError('10.0.0.2:6379', false, new Error('next try in 5s')),
      new NodeReadError('10.0.0.2:6379', true, reply),
      new Error('MOVED 8209 10.0.0.9:6379'),
      new NodeReadError('10.0.0.2:6379', false, new Error('Connection timeout')),
      new NodeReadError('10.0.0.2:6379', true, reply),
    ];
    const client = { call: jest.fn(async () => Promise.reject(failures.shift())) };
    const svc = new DiscoveryReaderService({} as ConnectionRegistry, makeKeys());
    const log = jest.spyOn((svc as unknown as { logger: Logger }).logger, 'log').mockImplementation(() => undefined);
    const warn = jest.spyOn((svc as unknown as { logger: Logger }).logger, 'warn').mockImplementation(() => undefined);

    for (let i = 0; i < 6; i++) {
      await expect(svc.discoverWithClient(client as never, ON_C1)).resolves.toEqual([]);
    }

    expect(log.mock.calls.map(([line]) => line)).toEqual([
      'Discovery registry lives on cluster node 10.0.0.2:6379, which this connection cannot reach (next try in 20s); AI instances are not discovered, which is not the same as none being registered',
      "Discovery registry lives on cluster node 10.0.0.2:6379, which denied the read (NOPERM no permissions to run the 'hgetall' command); AI instances are not discovered, which is not the same as none being registered",
      'Discovery registry lives on a cluster node this connection could not read (MOVED 8209 10.0.0.9:6379); AI instances are not discovered, which is not the same as none being registered',
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns about a reply another node gave that is about the key, as on its own node', async () => {
    const wrongType = Object.assign(new Error('WRONGTYPE Operation against a key'), {
      name: 'ReplyError',
    });
    const client = {
      call: jest.fn().mockRejectedValue(new NodeReadError('10.0.0.2:6379', true, wrongType)),
    };
    const svc = new DiscoveryReaderService({} as ConnectionRegistry, makeKeys());
    const log = jest.spyOn((svc as unknown as { logger: Logger }).logger, 'log').mockImplementation(() => undefined);
    const warn = jest.spyOn((svc as unknown as { logger: Logger }).logger, 'warn').mockImplementation(() => undefined);

    await expect(svc.discoverWithClient(client as never, ON_C1)).resolves.toEqual([]);

    expect(log).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      'Failed to read discovery registry: WRONGTYPE Operation against a key',
    );
  });

  it('gives the reason of a failed read until the registry is read again', async () => {
    let reply: () => unknown = () => [];
    const svc = new DiscoveryReaderService(makeStableRegistry(() => reply()), makeKeys());
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const reasonAfter = async (next: () => unknown) => {
      reply = next;
      expect(await svc.discover('c1')).toEqual([]);
      return svc.unreadReason('c1');
    };

    expect(await reasonAfter(() => [])).toBeNull();
    expect(
      await reasonAfter(() => {
        throw new Error('MOVED 8209 10.0.0.2:6379');
      }),
    ).toBe(
      'it is on a cluster node this connection could not read (MOVED 8209 10.0.0.2:6379)',
    );
    expect(
      await reasonAfter(() => {
        throw new Error('Command timed out');
      }),
    ).toBe('Command timed out');
    expect(await reasonAfter(() => [])).toBeNull();
    log.mockRestore();
    warn.mockRestore();
  });

  it('has no reason for a member its cluster seed reads for', () => {
    const svc = new DiscoveryReaderService(makeStableRegistry(() => []), makeKeys(true));
    expect(svc.unreadReason('member')).toBeNull();
  });

  it('says nothing about an empty registry', async () => {
    const svc = new DiscoveryReaderService(makeRegistry(() => []), makeKeys());
    const log = jest.spyOn((svc as unknown as { logger: Logger }).logger, 'log').mockImplementation(() => undefined);
    const warn = jest.spyOn((svc as unknown as { logger: Logger }).logger, 'warn').mockImplementation(() => undefined);

    await expect(svc.discover('c1')).resolves.toEqual([]);

    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('reads through the reader the router gives the connection', async () => {
    const own: CallFn = () => {
      throw new Error('MOVED 8209 10.244.2.3:6379');
    };
    const routed = {
      call: jest.fn(async (cmd: string) =>
        cmd === 'HGETALL' ? ['app', marker({ prefix: 'app' })] : '2026-07-10T00:00:00.000Z',
      ),
    };
    const keys = makeKeys();
    (keys.readerFor as jest.Mock).mockReturnValue(routed);
    const svc = new DiscoveryReaderService(makeRegistry(own), keys);

    const instances = await svc.discover('seed');

    expect(keys.readerFor).toHaveBeenCalledWith('seed', expect.anything());
    expect(instances).toHaveLength(1);
    expect(instances[0].alive).toBe(true);
  });

  it('discovers nothing on a member its cluster seed reads for', async () => {
    const call = jest.fn();
    const svc = new DiscoveryReaderService(makeRegistry(call), makeKeys(true));

    await expect(svc.discover('member')).resolves.toEqual([]);

    expect(call).not.toHaveBeenCalled();
  });

  it('returns [] on an empty registry', async () => {
    const call: CallFn = () => [];
    const svc = new DiscoveryReaderService(makeRegistry(call), makeKeys());

    await expect(svc.discover('c1')).resolves.toEqual([]);
  });
});
