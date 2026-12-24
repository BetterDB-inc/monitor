import Valkey from 'iovalkey';
import {
  callHfeForKey,
  createHashFieldTtlContext,
  isExpiredFieldTtl,
  noteKeyNotCopied,
  readFieldTtls,
  writeHashPage,
} from '../execution/hash-field-ttl';
import { attachRecordingBatch } from './hfe-mock-clients';
import { pushHashFieldTtlNotices } from '../execution/command-migration-worker';

const f1 = Buffer.from('f1');
const f2 = Buffer.from('f2');
const f3 = Buffer.from('f3');
const v = Buffer.from('v');

const asValkey = (client: unknown) => client as Valkey;

function sourceClient(call: jest.Mock) {
  const client: { call: jest.Mock; hlen: jest.Mock; pipeline?: jest.Mock } = {
    call,
    hlen: jest.fn().mockResolvedValue(3),
  };
  const batches = attachRecordingBatch(client, 'pipeline');
  return { client, batches };
}

describe('hash-field-ttl / callHfeForKey', () => {
  it('pipelines the HFE command behind HLEN so a cluster client can route it', async () => {
    const { client, batches } = sourceClient(jest.fn().mockResolvedValue([5000]));

    expect(await callHfeForKey(asValkey(client), 'h', 'HPTTL', 'FIELDS', '1', f1)).toEqual([5000]);
    expect(batches).toHaveLength(1);
    expect(batches[0].queue.map((q) => q.name)).toEqual(['hlen', 'call']);
    expect(batches[0].queue[0].args).toEqual(['h']);
    expect(batches[0].queue[1].args).toEqual(['HPTTL', 'h', 'FIELDS', '1', f1]);
  });

  it('throws the HFE command error', async () => {
    const { client } = sourceClient(jest.fn().mockRejectedValue(new Error('NOPERM no')));
    await expect(callHfeForKey(asValkey(client), 'h', 'HPTTL')).rejects.toThrow('NOPERM');
  });
});

describe('hash-field-ttl / readFieldTtls', () => {
  it('returns numeric TTLs from a supported source and marks it supported', async () => {
    const { client } = sourceClient(jest.fn().mockResolvedValue([5000, '-1']));
    const ctx = createHashFieldTtlContext();

    expect(await readFieldTtls(asValkey(client), 'h', [f1, f2], ctx)).toEqual([5000, -1]);
    expect(ctx.source).toBe('supported');
    expect(client.call).toHaveBeenCalledWith('HPTTL', 'h', 'FIELDS', '2', f1, f2);
  });

  it('returns null on unknown command and does not probe again', async () => {
    const { client } = sourceClient(jest.fn().mockRejectedValue(new Error("ERR unknown command 'HPTTL'")));
    const ctx = createHashFieldTtlContext();

    expect(await readFieldTtls(asValkey(client), 'h', [f1], ctx)).toBeNull();
    expect(ctx.source).toBe('unsupported');
    expect(await readFieldTtls(asValkey(client), 'h2', [f1], ctx)).toBeNull();
    expect(client.call).toHaveBeenCalledTimes(1);
  });

  it('returns null on NOPERM, marks denied, and memoizes', async () => {
    const { client } = sourceClient(jest.fn().mockRejectedValue(new Error('NOPERM this user has no permissions')));
    const ctx = createHashFieldTtlContext();

    expect(await readFieldTtls(asValkey(client), 'h', [f1], ctx)).toBeNull();
    expect(ctx.source).toBe('denied');
    expect(await readFieldTtls(asValkey(client), 'h', [f1], ctx)).toBeNull();
    expect(client.call).toHaveBeenCalledTimes(1);
  });

  it('keeps a denial once seen, even if a concurrent probe then succeeds', async () => {
    const call = jest.fn()
      .mockRejectedValueOnce(new Error('NOPERM this user has no permissions'))
      .mockResolvedValueOnce([5000]);
    const { client } = sourceClient(call);
    const ctx = createHashFieldTtlContext();

    // Both probes start before either settles, as with keys migrated in parallel.
    await Promise.all([
      readFieldTtls(asValkey(client), 'h1', [f1], ctx),
      readFieldTtls(asValkey(client), 'h2', [f1], ctx),
    ]);

    expect(ctx.sourceDenied).toBe(true);
    const job = { notices: [] as string[] };
    pushHashFieldTtlNotices(job as never, ctx);
    expect(job.notices).toEqual([expect.stringContaining('NOPERM')]);
  });

  it('rethrows other errors', async () => {
    const { client } = sourceClient(jest.fn().mockRejectedValue(new Error('LOADING dataset')));
    const ctx = createHashFieldTtlContext();

    await expect(readFieldTtls(asValkey(client), 'h', [f1], ctx)).rejects.toThrow('LOADING');
    expect(ctx.source).toBe('unknown');
  });

  it('does not call the server for an empty field list', async () => {
    const { client } = sourceClient(jest.fn());
    expect(await readFieldTtls(asValkey(client), 'h', [], createHashFieldTtlContext())).toBeNull();
    expect(client.pipeline!).not.toHaveBeenCalled();
  });
});

describe('hash-field-ttl / writeHashPage', () => {
  function createTarget(call: jest.Mock = jest.fn().mockResolvedValue(1)) {
    const target: { call: jest.Mock; hset: jest.Mock; hdel: jest.Mock; multi?: jest.Mock } = {
      call,
      // Direct (non-MULTI) writes; they delegate to call so one mock sees every command.
      hset: jest.fn((...a: unknown[]) => call('HSET', ...a)),
      hdel: jest.fn((...a: unknown[]) => call('HDEL', ...a)),
    };
    const multis = attachRecordingBatch(target, 'multi', { transaction: true });
    return { target, multis };
  }

  const unknownHpexpire = (cmd: string) =>
    cmd === 'HPEXPIRE' ? Promise.reject(new Error("ERR unknown command 'HPEXPIRE'")) : Promise.resolve(1);

  it('writes a plain HSET, without MULTI, when no field has a TTL', async () => {
    const { target } = createTarget();
    const ctx = createHashFieldTtlContext();

    expect(await writeHashPage(asValkey(target), 'tmp', [f1, v, f2, v], [-1, -1], ctx)).toBe(2);
    expect(target.call).toHaveBeenCalledWith('HSET', 'tmp', f1, v, f2, v);
    expect(target.multi!).not.toHaveBeenCalled();
    expect(ctx.target).toBe('unknown');
  });

  it('writes a plain HSET when field TTLs are unknown (null)', async () => {
    const { target } = createTarget();
    expect(await writeHashPage(asValkey(target), 'tmp', [f1, v], null, createHashFieldTtlContext())).toBe(1);
    expect(target.call).toHaveBeenCalledWith('HSET', 'tmp', f1, v);
    expect(target.multi!).not.toHaveBeenCalled();
  });

  it('sends HSET and grouped HPEXPIREs in one MULTI, HSET first so it routes the slot', async () => {
    const { target, multis } = createTarget();
    const ctx = createHashFieldTtlContext();

    const n = await writeHashPage(asValkey(target), 'tmp', [f1, v, f2, v, f3, v], [5000, 5000, 9000], ctx);

    expect(n).toBe(3);
    expect(multis).toHaveLength(1);
    expect(multis[0].queue.map((q) => (q.name === 'call' ? q.args[0] : q.name))).toEqual(['hset', 'HPEXPIRE', 'HPEXPIRE']);
    expect(target.call).toHaveBeenCalledWith('HPEXPIRE', 'tmp', '5000', 'FIELDS', '2', f1, f2);
    expect(target.call).toHaveBeenCalledWith('HPEXPIRE', 'tmp', '9000', 'FIELDS', '1', f3);
    expect(ctx.fieldsWithTtl).toBe(3);
    expect(ctx.target).toBe('supported');
  });

  it('does not write fields that expired (-2) or have 0 ms left', async () => {
    const { target, multis } = createTarget();
    const ctx = createHashFieldTtlContext();

    const n = await writeHashPage(asValkey(target), 'tmp', [f1, v, f2, v, f3, v], [-2, 0, 5000], ctx);

    expect(n).toBe(1);
    expect(multis[0].queue[0]).toEqual({ name: 'hset', args: ['tmp', f3, v] });
    expect(multis[0].queue[1]).toEqual({ name: 'hdel', args: ['tmp', f1, f2] });
    expect(target.call).toHaveBeenCalledWith('HPEXPIRE', 'tmp', '5000', 'FIELDS', '1', f3);
  });

  it('writes nothing when every field on the page expired, but HDELs them in case an earlier page copied them', async () => {
    const { target } = createTarget();
    expect(await writeHashPage(asValkey(target), 'tmp', [f1, v], [-2], createHashFieldTtlContext())).toBe(0);
    expect(target.hdel).toHaveBeenCalledWith('tmp', f1);
    expect(target.hset).not.toHaveBeenCalled();
    expect(target.multi!).not.toHaveBeenCalled();
  });

  it('HDELs an expired field together with the HSET when no field on the page has a TTL', async () => {
    const { target, multis } = createTarget();
    expect(await writeHashPage(asValkey(target), 'tmp', [f1, v, f2, v], [-1, -2], createHashFieldTtlContext())).toBe(1);
    expect(multis[0].queue).toEqual([
      { name: 'hset', args: ['tmp', f1, v] },
      { name: 'hdel', args: ['tmp', f2] },
    ]);
  });

  it('fails loudly when the target lacks HFE, then fails fast without a MULTI', async () => {
    const { target } = createTarget(jest.fn().mockImplementation(unknownHpexpire));
    const ctx = createHashFieldTtlContext();

    await expect(writeHashPage(asValkey(target), 'tmp', [f1, v], [5000], ctx)).rejects.toThrow(
      '(needs Valkey 9.0+ or Redis 7.4+); 1 field TTL(s) would be lost',
    );
    expect(ctx.target).toBe('unsupported');
    expect(ctx.fieldsWithTtl).toBe(0);

    target.multi!.mockClear();
    await expect(writeHashPage(asValkey(target), 'tmp', [f1, v], [5000], ctx)).rejects.toThrow('Valkey 9.0+');
    expect(target.multi!).not.toHaveBeenCalled();
  });

  it('copies the page without field TTLs when dropFieldTtls is set (forced migration)', async () => {
    const { target } = createTarget(jest.fn().mockImplementation(unknownHpexpire));
    const ctx = createHashFieldTtlContext({ dropFieldTtls: true });

    expect(await writeHashPage(asValkey(target), 'tmp', [f1, v, f2, v], [5000, -1], ctx)).toBe(2);
    expect(ctx.target).toBe('unsupported');
    expect(ctx.fieldTtlsDropped).toBe(1);
    expect(ctx.fieldsWithTtl).toBe(0);
    // The aborted MULTI wrote nothing; the retry is a plain HSET.
    expect(target.call).toHaveBeenLastCalledWith('HSET', 'tmp', f1, v, f2, v);

    target.multi!.mockClear();
    expect(await writeHashPage(asValkey(target), 'tmp', [f3, v], [9000], ctx)).toBe(1);
    expect(target.multi!).not.toHaveBeenCalled();
    expect(ctx.fieldTtlsDropped).toBe(2);
  });

  it('rethrows other target errors unchanged', async () => {
    const oom = new Error('OOM command not allowed');
    const { target } = createTarget(jest.fn().mockRejectedValue(oom));
    const ctx = createHashFieldTtlContext({ dropFieldTtls: true });

    await expect(writeHashPage(asValkey(target), 'tmp', [f1, v], [5000], ctx)).rejects.toBe(oom);
    expect(ctx.target).toBe('unknown');
  });
});

describe('hash-field-ttl / cluster routing with real iovalkey commands', () => {
  // iovalkey's cluster client takes a pipeline's slot from the keys its Command
  // objects report (Command#getKeys). Build the real commands, without a server,
  // and check that each batch starts with a command that names the key.
  let client: Valkey;
  const queued: { name: string; keys: (string | Buffer)[] }[][] = [];

  function capture(batch: ReturnType<Valkey['pipeline']>, replies: unknown[]) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cmds = (batch as any)._queue as { name: string; getKeys(): (string | Buffer)[] }[];
    batch.exec = jest.fn(async () => {
      queued.push(cmds.map((c) => ({ name: c.name, keys: c.getKeys() })));
      return replies.map((r) => [null, r]) as [Error | null, unknown][];
    });
    return batch;
  }

  beforeEach(() => {
    queued.length = 0;
    client = new Valkey({ lazyConnect: true });
  });
  afterEach(() => client.disconnect());

  const keysOf = (batch: { name: string; keys: (string | Buffer)[] }[]) =>
    batch.filter((c) => c.keys.length > 0).map((c) => [c.name, c.keys.map(String)]);

  it('HPTTL on the source rides behind HLEN, which carries the key', async () => {
    const realPipeline = client.pipeline.bind(client);
    jest.spyOn(client, 'pipeline').mockImplementation(() => capture(realPipeline(), [1, [5000]]));

    await readFieldTtls(client, 'user:1', [f1], createHashFieldTtlContext());

    expect(keysOf(queued[0])).toEqual([['hlen', ['user:1']]]);
  });

  it('the target MULTI with field TTLs is routed by its HSET', async () => {
    const realMulti = client.multi.bind(client);
    jest.spyOn(client, 'multi').mockImplementation(() => capture(realMulti() as never, [1, 1, [1]]) as never);

    await writeHashPage(client, 'user:1', [f1, v, f2, v], [5000, -2], createHashFieldTtlContext());

    expect(keysOf(queued[0])).toEqual([
      ['hset', ['user:1']],
      ['hdel', ['user:1']],
    ]);
  });

  it('HSET alone, without field TTLs, names its key', async () => {
    const sent: { name: string; keys: string[] }[] = [];
    jest.spyOn(client, 'sendCommand').mockImplementation((cmd) => {
      sent.push({ name: cmd.name, keys: cmd.getKeys().map(String) });
      cmd.resolve(1);
      return cmd.promise;
    });

    await writeHashPage(client, 'user:1', [f1, v], [-1], createHashFieldTtlContext());

    expect(sent).toEqual([{ name: 'hset', keys: ['user:1'] }]);
  });
});

describe('hash-field-ttl / noteKeyNotCopied', () => {
  it('counts every key but lists only the first 20', () => {
    const ctx = createHashFieldTtlContext();
    for (let i = 0; i < 25; i++) noteKeyNotCopied(ctx, `h:${i}`);
    expect(ctx.keysNotCopiedCount).toBe(25);
    expect(ctx.keysNotCopied).toHaveLength(20);
  });
});

describe('hash-field-ttl / isExpiredFieldTtl', () => {
  it.each([
    [-2, true],
    [0, true],
    [-1, false],
    [1, false],
    [5000, false],
  ])('%d -> %s', (ttl, expected) => {
    expect(isExpiredFieldTtl(ttl)).toBe(expected);
  });
});

describe('hash-field-ttl / pushHashFieldTtlNotices', () => {
  it('pushes nothing when every field TTL was copied', () => {
    const job = { notices: [] as string[] };
    pushHashFieldTtlNotices(job as never, createHashFieldTtlContext());
    expect(job.notices).toEqual([]);
  });

  it('explains denied, dropped and not-copied field TTLs', () => {
    const job = { notices: [] as string[] };
    const ctx = createHashFieldTtlContext({ dropFieldTtls: true });
    ctx.source = 'denied';
    ctx.sourceDenied = true;
    ctx.fieldTtlsDropped = 3;
    for (let i = 0; i < 22; i++) noteKeyNotCopied(ctx, `h:${i}`);

    pushHashFieldTtlNotices(job as never, ctx);

    expect(job.notices).toHaveLength(3);
    expect(job.notices[0]).toContain('NOPERM');
    expect(job.notices[1]).toContain('dropped on 3 field(s)');
    expect(job.notices[2]).toContain('22 hash(es)');
    expect(job.notices[2]).toContain('and 2 more');
  });
});
