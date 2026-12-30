import type Valkey from 'iovalkey';
import { validateSample } from '../validation/sample-validator';
import { attachRecordingBatch } from './hfe-mock-clients';

describe('validateSample / streams', () => {
  function client(groups: unknown[]): Valkey {
    const mock = {
      scanBuffer: jest.fn().mockResolvedValue(['0', [Buffer.from('jobs')]]),
      pipeline: jest.fn().mockReturnValue({
        type: jest.fn().mockReturnThis(),
        exec: jest.fn().mockResolvedValue([[null, 'stream']]),
      }),
      type: jest.fn().mockResolvedValue('stream'),
      exists: jest.fn().mockResolvedValue(1),
      pttl: jest.fn().mockResolvedValue(-1),
      xlen: jest.fn().mockResolvedValue(4),
      call: jest
        .fn()
        .mockImplementation((cmd: string, sub: string) =>
          Promise.resolve(cmd === 'XINFO' && sub === 'GROUPS' ? groups : null),
        ),
    };
    return mock as unknown as Valkey;
  }
  const workers = ['name', 'workers', 'consumers', 1, 'pending', 2, 'last-delivered-id', '3-0'];

  it('flags a stream whose consumer groups did not reach the target', async () => {
    const result = await validateSample(client([workers]), client([]), 10);

    expect(result.valueMismatches).toBe(1);
    expect(result.issues[0].detail).toBe(
      'consumer groups differ (source: workers@3-0, target: none)',
    );
  });

  it('matches when groups and their last-delivered IDs agree', async () => {
    const result = await validateSample(client([workers]), client([workers]), 10);

    expect(result.matched).toBe(1);
    expect(result.issues).toEqual([]);
  });
});

describe('validateSample / hash field TTLs', () => {
  const unknownCommand = new Error("ERR unknown command 'HPTTL'");

  function hashClient(ttls: number[] | Error, fieldCount = 2): Valkey & { call: jest.Mock } {
    const fields: Buffer[] = [];
    for (let i = 0; i < fieldCount; i++) fields.push(Buffer.from(`f${i}`), Buffer.from(`v${i}`));
    const mock = {
      scanBuffer: jest.fn().mockResolvedValue(['0', [Buffer.from('h')]]),
      pttl: jest.fn().mockResolvedValue(-1),
      type: jest.fn().mockResolvedValue('hash'),
      hlen: jest.fn().mockResolvedValue(fieldCount),
      hscanBuffer: jest.fn().mockResolvedValue(['0', fields]),
      call: jest
        .fn()
        .mockImplementation(() => (ttls instanceof Error ? Promise.reject(ttls) : Promise.resolve(ttls))),
    };
    // TYPE and the HLEN-routed HPTTL both go through pipelines backed by the mocks above.
    attachRecordingBatch(mock, 'pipeline');
    return mock as unknown as Valkey & { call: jest.Mock };
  }

  it('flags field TTLs that did not reach the target', async () => {
    const result = await validateSample(hashClient([5000, -1]), hashClient([-1, -1]), 10);

    expect(result.valueMismatches).toBe(1);
    expect(result.issues[0].detail).toBe('1 field TTL(s) missing on target');
  });

  it('flags field TTLs that exist only on the target', async () => {
    const result = await validateSample(hashClient([-1, -1]), hashClient([-1, 4000]), 10);

    expect(result.issues[0].detail).toBe('1 field(s) have a TTL on target but not on source');
  });

  it('compares TTL presence, not remaining time', async () => {
    const result = await validateSample(hashClient([5000, -1]), hashClient([4900, -1]), 10);

    expect(result.matched).toBe(1);
  });

  it('does not fail when either side lacks HFE', async () => {
    const a = await validateSample(hashClient(unknownCommand), hashClient([5000, -1]), 10);
    const b = await validateSample(hashClient([5000, -1]), hashClient(unknownCommand), 10);

    expect(a.matched).toBe(1);
    expect(b.matched).toBe(1);
  });

  it('does not read HPTTL for hashes over 100 fields', async () => {
    const source = hashClient([5000], 150);
    const target = hashClient([-1], 150);

    const result = await validateSample(source, target, 10);

    expect(result.matched).toBe(1);
    expect(source.call).not.toHaveBeenCalled();
    expect(target.call).not.toHaveBeenCalled();
  });
});

describe('validateSample / verdict per key', () => {
  type Key = { type: 'string' | 'zset'; value: string | string[]; pttl?: number };

  /** A standalone server holding `keys`, by the latin1 form of their names. */
  function server(keys: Record<string, Key>) {
    const get = (name: Buffer): Key | undefined => keys[name.toString('latin1')];
    const type = jest.fn(async (name: Buffer) => get(name)?.type ?? 'none');
    const client = {
      scanBuffer: jest.fn(async () => ['0', Object.keys(keys).map((key) => Buffer.from(key, 'latin1'))]),
      type,
      pttl: jest.fn(async (name: Buffer) => (get(name) ? (get(name)?.pttl ?? -1) : -2)),
      getBuffer: jest.fn(async (name: Buffer) => {
        const value = get(name)?.value;
        return value === undefined ? null : Buffer.from(String(value));
      }),
      zcard: jest.fn(async (name: Buffer) => (get(name)?.value.length ?? 0) / 2),
      callBuffer: jest.fn(async (_command: string, name: Buffer) =>
        ((get(name)?.value ?? []) as string[]).map((item) => Buffer.from(item)),
      ),
    };
    attachRecordingBatch(client, 'pipeline');
    return client;
  }
  const validate = (source: unknown, target: unknown) =>
    validateSample(source as Valkey, target as Valkey, 10);
  const text = (value: string, pttl?: number): Key => ({ type: 'string', value, pttl });
  const zset = (...value: string[]): Key => ({ type: 'zset', value });

  it('accepts a score that the two server versions print differently', async () => {
    const source = server({ board: zset('a', '0.10000000000000001', 'b', 'inf') });
    const target = server({ board: zset('a', '0.1', 'b', 'inf') });

    expect(await validate(source, target)).toMatchObject({ sampledKeys: 1, matched: 1 });
  });

  it('still flags a different score', async () => {
    const result = await validate(server({ z: zset('a', '0.1') }), server({ z: zset('a', '0.2') }));

    expect(result.issues[0].detail).toBe('zset member or score differs');
  });

  it('flags a key that expires on one side only', async () => {
    const lost = await validate(server({ s: text('x', 5000) }), server({ s: text('x') }));
    const added = await validate(server({ s: text('x') }), server({ s: text('x', 5000) }));
    const same = await validate(server({ s: text('x', 5000) }), server({ s: text('x', 4000) }));

    expect(lost.issues[0]).toMatchObject({ status: 'value_mismatch', detail: 'TTL missing on target' });
    expect(added.issues[0].detail).toBe('has a TTL on target but not on source');
    expect(same.matched).toBe(1);
  });

  it('does not fail when the user may not run PTTL', async () => {
    const target = server({ s: text('x') });
    target.pttl.mockRejectedValue(new Error('NOPERM this user has no permissions to run pttl'));

    expect((await validate(server({ s: text('x', 5000) }), target)).matched).toBe(1);
  });

  it('checks keys whose name is not valid UTF-8', async () => {
    const name = '\xac\xed\x00\x05t\x00\x04user';
    const result = await validate(server({ [name]: text('right') }), server({ [name]: text('wrong') }));

    expect(result).toMatchObject({ sampledKeys: 1, valueMismatches: 1 });
    expect(result.issues[0].key).toContain('user');
  });

  it('does not count a key that expired on the source during the validation', async () => {
    const keys: Record<string, Key> = { gone: text('x', 5), kept: text('y') };
    const source = server(keys);
    const target = server({});
    // The sample is taken, then the key expires on both sides.
    target.type.mockImplementationOnce(async () => {
      delete keys.gone;
      return 'none';
    });

    const result = await validate(source, target);
    expect(result).toMatchObject({ sampledKeys: 1, missing: 1 });
    expect(result.issues[0].key).toBe('kept');
  });

  it('rejects when TYPE fails, instead of reporting an empty sample as clean', async () => {
    const source = server({ s: text('x') });
    source.type.mockRejectedValue(new Error('NOPERM this user has no permissions to run type'));

    await expect(validate(source, server({}))).rejects.toThrow('NOPERM');
  });
});
