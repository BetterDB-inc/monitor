import calculateSlot from 'cluster-key-slot';
import type { ExecutionJob } from './execution-job';

/**
 * A source cluster of three nodes whose slots change owner while the real worker
 * copies it. Node clients answer as a server does: SCAN lists what the node holds
 * whatever its role, and a key command for a slot it does not own gets MOVED.
 */
interface FakeNode {
  host: string;
  role: 'master' | 'slave';
  slots: Set<number>;
  migrating: Map<number, string>;
  keys: Map<string, string>;
  down: boolean;
  /** Down, but the others only suspect it so far (`fail?`) and still list it as the owner. */
  suspected?: boolean;
}

const mockNodes = new Map<string, FakeNode>();
const mockTarget = new Map<string, string>();
const mockOpened: string[] = [];
const mockScans: string[] = [];
let mockOnScan: (host: string, cursor: string) => void = () => undefined;
let mockOnDbsize: (host: string) => void = () => undefined;
/** Runs before a CLUSTER command is answered; it may throw the reply. */
let mockOnCluster: (host: string, command: string) => void = () => undefined;
/** Runs after COUNTKEYSINSLOT has counted, before the next command. */
let mockAfterCount: (host: string, slot: number) => void = () => undefined;
let mockTypeError: ((host: string, key: string) => string | undefined) | undefined;

const mockSlot = (key: string) => calculateSlot(key);

const mockNodesRaw = (asked: string) =>
  [...mockNodes.values()]
    .filter((node) => !node.down || node.host !== asked)
    .map((node) => {
      const flags = [
        ...(node.host === asked ? ['myself'] : []),
        node.role,
        ...(node.down ? [node.suspected ? 'fail?' : 'fail'] : []),
      ].join(',');
      const own = [...node.slots].sort((a, b) => a - b).map(String);
      const open =
        node.host === asked ? [...node.migrating].map(([slot, to]) => `[${slot}->-${to}]`) : [];
      return [node.host, `${node.host}:6379@16379`, flags, '-', '0', '0', '1', 'connected']
        .concat(own, open)
        .join(' ');
    })
    .join('\n');

jest.mock('iovalkey', () => {
  const PAGE = 2;
  const ctor = jest.fn().mockImplementation((opts: { host: string; connectionName: string }) => {
    if (opts.connectionName === 'BetterDB-Migration-Target') {
      return {
        status: 'ready',
        on: jest.fn(),
        connect: async () => undefined,
        quit: async () => 'OK',
        disconnect: jest.fn(),
        set: async (key: string, value: Buffer) => {
          mockTarget.set(key, value.toString());
        },
      };
    }
    const node = () => mockNodes.get(opts.host)!;
    const serve = (key: string) => {
      if (node().down) throw new Error('Connection is closed.');
      const refused = mockTypeError?.(opts.host, key);
      if (refused) throw new Error(refused);
      if (!node().slots.has(mockSlot(key)))
        throw new Error(`MOVED ${mockSlot(key)} elsewhere:6379`);
      return node().keys.get(key) ?? null;
    };
    mockOpened.push(opts.host);
    return {
      options: opts,
      get status() {
        return node().down ? 'reconnecting' : 'ready';
      },
      on: jest.fn(),
      connect: async () => {
        if (node().down) throw new Error('Connection is closed.');
      },
      quit: async () => 'OK',
      disconnect: jest.fn(),
      call: async (...args: string[]) => {
        if (node().down) throw new Error('Connection is closed.');
        mockOnCluster(opts.host, args[1]);
        const inSlot = () => [...node().keys.keys()].filter((key) => mockSlot(key) === Number(args[2]));
        if (args[1] === 'COUNTKEYSINSLOT') {
          const counted = inSlot().length;
          mockAfterCount(opts.host, Number(args[2]));
          return counted;
        }
        if (args[1] === 'GETKEYSINSLOT') return inSlot().slice(0, Number(args[3]));
        return mockNodesRaw(opts.host);
      },
      dbsize: async () => {
        mockOnDbsize(opts.host);
        return node().keys.size;
      },
      scan: async (cursor: string) => {
        mockScans.push(`${opts.host}:${cursor}`);
        mockOnScan(opts.host, cursor);
        if (node().down) throw new Error('Connection is closed.');
        const all = [...node().keys.keys()].sort();
        const from = Number(cursor);
        const next = from + PAGE;
        return [next >= all.length ? '0' : String(next), all.slice(from, next)];
      },
      pipeline: () => {
        const keys: string[] = [];
        return {
          type: (key: string) => keys.push(key),
          exec: async () =>
            keys.map((key) => {
              try {
                return [null, serve(key) === null ? 'none' : 'string'];
              } catch (err) {
                return [err, null];
              }
            }),
        };
      },
      getBuffer: async (key: string) => {
        const value = serve(key);
        return value === null ? null : Buffer.from(value);
      },
      pttl: async () => -1,
    };
  });
  return { __esModule: true, default: ctor, Cluster: jest.fn() };
});

import { runCommandMigration } from './command-migration-worker';

const KEYS = Array.from({ length: 24 }, (_, index) => `key:${index}`);
const source = { id: 's', name: 's', host: 'a', port: 6379, createdAt: 0 };
const target = { id: 't', name: 't', host: 'target', port: 6379, createdAt: 0 };

const nodeOf = (host: string) => mockNodes.get(host)!;

function addNode(host: string, role: FakeNode['role'] = 'master'): void {
  mockNodes.set(host, {
    host,
    role,
    slots: new Set(),
    migrating: new Map(),
    keys: new Map(),
    down: false,
  });
}

function moveSlots(from: string, to: string, picked: Iterable<number>): void {
  for (const slot of [...picked]) {
    nodeOf(from).slots.delete(slot);
    nodeOf(to).slots.add(slot);
    for (const [key, value] of [...nodeOf(from).keys]) {
      if (mockSlot(key) !== slot) continue;
      nodeOf(from).keys.delete(key);
      nodeOf(to).keys.set(key, value);
    }
  }
}

/** The replica takes over with every key; the old primary keeps its copy, as a server does. */
function failOver(primary: string, replica: string): void {
  addNode(replica);
  nodeOf(replica).slots = new Set(nodeOf(primary).slots);
  nodeOf(replica).keys = new Map(nodeOf(primary).keys);
  nodeOf(primary).role = 'slave';
  nodeOf(primary).slots = new Set();
}

function makeJob(): ExecutionJob {
  return {
    id: 'job',
    mode: 'command',
    status: 'running',
    startedAt: 0,
    keysTransferred: 0,
    bytesTransferred: 0,
    keysSkipped: 0,
    totalKeys: 0,
    logs: [],
    notices: [],
    progress: 0,
  } as unknown as ExecutionJob;
}

const run = (job: ExecutionJob, sourceIsCluster = true) =>
  runCommandMigration({
    sourceConfig: source,
    targetConfig: target,
    sourceIsCluster,
    targetIsCluster: false,
    job,
    maxLogLines: 200,
    catchUpWaitMs: 0,
    failoverWaitMs: 0,
  });

/** Runs `change` the first time `host` is asked for a SCAN page after its first. */
function during(host: string, change: () => void): void {
  let done = false;
  mockOnScan = (scanned, cursor) => {
    if (done || scanned !== host || cursor === '0') return;
    done = true;
    change();
  };
}

beforeEach(() => {
  mockNodes.clear();
  mockTarget.clear();
  mockOpened.length = 0;
  mockScans.length = 0;
  mockOnScan = () => undefined;
  mockOnDbsize = () => undefined;
  mockOnCluster = () => undefined;
  mockAfterCount = () => undefined;
  mockTypeError = undefined;
  for (const host of ['a', 'b', 'c']) addNode(host);
  for (const [index, key] of KEYS.entries()) {
    const owner = nodeOf('abc'[index % 3]);
    owner.slots.add(mockSlot(key));
    owner.keys.set(key, `value:${index}`);
  }
});

describe('a command-mode copy while the source cluster changes', () => {
  it('copies every key once when nothing moves, and reads no node twice', async () => {
    const job = makeJob();
    await run(job);

    expect([...mockTarget.keys()].sort()).toEqual([...KEYS].sort());
    expect(job).toMatchObject({ keysTransferred: 24, keysSkipped: 0, progress: 100, notices: [] });
    expect(mockOpened.filter((host) => host === 'b')).toHaveLength(1);
  });

  it('copies slots that move from a node not read yet to one already read', async () => {
    const job = makeJob();
    during('b', () => moveSlots('c', 'a', [...nodeOf('c').slots].slice(0, 4)));
    await run(job);

    expect(mockTarget.size).toBe(24);
    expect(job).toMatchObject({ keysTransferred: 24, keysSkipped: 0, progress: 100 });
    expect(job.notices).toEqual([
      '4 slots changed owner during the copy (a slot move or a failover). BetterDB read them again from the node that owns them now.',
    ]);
    // The catch-up reads the four slots with GETKEYSINSLOT, not a second SCAN of a.
    expect(mockScans.filter((scan) => scan === 'a:0')).toHaveLength(1);
  });

  it('counts each key once when its slots move to a node not read yet', async () => {
    const job = makeJob();
    during('b', () => moveSlots('a', 'c', [...nodeOf('a').slots]));
    await run(job);
    expect(mockTarget.size).toBe(24);
    expect(job).toMatchObject({ keysTransferred: 24, keysSkipped: 0, progress: 100, notices: [] });
  });

  it('does not read again, on a later full scan, a slot an earlier scan covered', async () => {
    const job = makeJob();
    const fromA = new Set([...nodeOf('a').keys.keys()]);
    const readOnC: string[] = [];
    // c fails every read of a key it took over from a: a second copy would overwrite a good one.
    mockTypeError = (host, key) => {
      if (host !== 'c' || !fromA.has(key)) return undefined;
      readOnC.push(key);
      return 'Command timed out';
    };
    during('b', () => moveSlots('a', 'c', [...nodeOf('a').slots]));
    await run(job);
    expect(readOnC).toEqual([]);
    expect(mockTarget.size).toBe(24);
    expect(job).toMatchObject({ keysTransferred: 24, keysSkipped: 0, progress: 100 });
  });

  it('copies a slot that moves away and back while the two nodes are read', async () => {
    const job = makeJob();
    const moved = [...nodeOf('a').slots].slice(-1);
    moveSlots('a', 'c', moved);
    let step = 0;
    mockOnScan = (host, cursor) => {
      // On c while a is read, back on a before c is read.
      if (step === 0 && host === 'b' && cursor === '0') {
        step = 1;
        moveSlots('c', 'a', moved);
      }
    };
    await run(job);

    expect(mockTarget.size).toBe(24);
    expect(job.keysTransferred).toBe(24);
  });

  it('reads the promoted replica when the shard being read fails over', async () => {
    const job = makeJob();
    during('a', () => failOver('a', 'a2'));
    await run(job);

    expect(mockTarget.size).toBe(24);
    expect(job).toMatchObject({ keysTransferred: 24, keysSkipped: 0, progress: 100 });
    expect(mockOpened).toContain('a2');
  });

  it('reads the promoted replica when the node being read dies', async () => {
    const job = makeJob();
    during('b', () => {
      failOver('b', 'b2');
      nodeOf('b').down = true;
    });
    await run(job);

    expect(mockTarget.size).toBe(24);
    expect(job).toMatchObject({ keysTransferred: 24, keysSkipped: 0, progress: 100 });
    expect(job.logs.join('\n')).toContain('Could not finish reading b:6379: Connection is closed.');
  });

  it('fails, naming the slots, when a slot stays half migrated', async () => {
    const job = makeJob();
    const stuck = [...nodeOf('b').slots][0];
    nodeOf('b').migrating.set(stuck, 'c');

    await expect(run(job)).rejects.toThrow(
      `1 slot kept moving or could not be read, so keys of ${stuck} may be missing on the target.`,
    );
    expect(job.progress).not.toBe(100);
  });

  it('fails when a shard dies and no replica takes over', async () => {
    const job = makeJob();
    const lost = nodeOf('c').slots.size;
    during('c', () => {
      nodeOf('c').down = true;
    });

    await expect(run(job)).rejects.toThrow(`${lost} slots kept moving or could not be read`);
  });

  it('names the last node error when it gives up', async () => {
    const job = makeJob();
    during('c', () => {
      nodeOf('c').down = true;
    });
    await expect(run(job)).rejects.toThrow(
      'The last error from a source node was c:6379: Connection is closed.',
    );
  });

  it('waits past its catch-up reads for a replica to take over slots that have no owner', async () => {
    const job = makeJob();
    during('c', () => {
      nodeOf('c').down = true;
      setTimeout(() => failOver('c', 'c2'), 150);
    });
    await runCommandMigration({
      sourceConfig: source,
      targetConfig: target,
      sourceIsCluster: true,
      targetIsCluster: false,
      job,
      maxLogLines: 200,
      catchUpWaitMs: 1,
      failoverWaitMs: 10_000,
    });
    expect(mockTarget.size).toBe(24);
    expect(job).toMatchObject({ keysTransferred: 24, keysSkipped: 0, progress: 100 });
  });

  it.each([
    ['had keys', 'key:2'],
    ['was empty', 'empty'],
  ])('copies a key written to a slot that %s after the catch-up counted it', async (_slot, tag) => {
    const job = makeJob();
    const slot = mockSlot(tag);
    const written = `{${tag}}:written`;
    nodeOf('c').slots.add(slot);
    during('b', () => moveSlots('c', 'a', [slot]));
    mockAfterCount = (host, counted) => {
      if (host === 'a' && counted === slot) nodeOf('a').keys.set(written, 'new');
    };
    await run(job);
    expect(mockTarget.get(written)).toBe('new');
    expect(mockTarget.size).toBe(25);
    expect(job).toMatchObject({ keysTransferred: 25, keysSkipped: 0, progress: 100 });
  });

  const runWaiting = (job: ExecutionJob, catchUpWaitMs: number, failoverWaitMs: number) =>
    runCommandMigration({
      sourceConfig: source,
      targetConfig: target,
      sourceIsCluster: true,
      targetIsCluster: false,
      job,
      maxLogLines: 200,
      catchUpWaitMs,
      failoverWaitMs,
    });

  it('reads a promoted replica again when its first reads fail after the catch-up reads', async () => {
    const job = makeJob();
    let refusals = 0;
    during('c', () => {
      nodeOf('c').down = true;
      setTimeout(() => failOver('c', 'c2'), 150);
    });
    mockOnCluster = (host) => {
      if (host === 'c2' && refusals++ < 2) throw new Error('LOADING dataset in memory');
    };
    await runWaiting(job, 1, 10_000);
    expect(refusals).toBeGreaterThan(2);
    expect(mockTarget.size).toBe(24);
    expect(job).toMatchObject({ keysTransferred: 24, keysSkipped: 0, progress: 100 });
  });

  it('stops retrying a promoted replica that never answers when the failover wait is over', async () => {
    const job = makeJob();
    during('c', () => {
      failOver('c', 'c2');
      nodeOf('c').down = true;
      nodeOf('c2').down = true;
    });
    await expect(runWaiting(job, 1, 100)).rejects.toThrow('kept moving or could not be read');
  });

  it('counts the failover wait from the end of the catch-up reads, not from the failure', async () => {
    const job = makeJob();
    // The catch-up reads alone wait 620 ms, longer than the whole failover wait.
    during('c', () => {
      nodeOf('c').down = true;
      setTimeout(() => failOver('c', 'c2'), 800);
    });
    await runWaiting(job, 20, 500);
    expect(mockTarget.size).toBe(24);
    expect(job.progress).toBe(100);
  });

  it('reads an owner that appears only at the look that would end the job', async () => {
    const job = makeJob();
    let looks = 0;
    during('c', () => {
      nodeOf('c').down = true;
      // Two looks per catch-up read; the 11th is the one after the fifth read.
      mockOnCluster = (host) => {
        if (host === 'a' && ++looks === 11) failOver('c', 'c2');
      };
    });
    await runWaiting(job, 0, 0);
    expect(mockTarget.size).toBe(24);
    expect(job.progress).toBe(100);
  });

  it('waits for the failover of a primary that is down but only suspected so far', async () => {
    const job = makeJob();
    during('c', () => {
      Object.assign(nodeOf('c'), { down: true, suspected: true });
      setTimeout(() => failOver('c', 'c2'), 150);
    });
    await runWaiting(job, 1, 10_000);
    expect(mockTarget.size).toBe(24);
    expect(job.progress).toBe(100);
  });

  it('fails when a primary dies without a replica before its scan starts', async () => {
    const job = makeJob();
    const lost = nodeOf('c').slots.size;
    // After the clients are open and before the slot owners are read: the others see it as failed.
    mockOnDbsize = (host) => {
      if (host === 'c') nodeOf('c').down = true;
    };
    await expect(run(job)).rejects.toThrow(`${lost} slots kept moving or could not be read`);
  });

  it('finds the promoted replicas when every primary fails over during its own scan', async () => {
    const job = makeJob();
    for (const host of ['a2', 'b2', 'c2']) addNode(host, 'slave');
    const failed = new Set<string>();
    mockOnScan = (host, cursor) => {
      if (cursor === '0' || failed.has(host) || !['a', 'b', 'c'].includes(host)) return;
      failed.add(host);
      failOver(host, `${host}2`);
      nodeOf(host).down = true;
    };
    await run(job);
    expect(mockTarget.size).toBe(24);
    expect(job).toMatchObject({ keysTransferred: 24, keysSkipped: 0, progress: 100 });
  });

  it('counts a key whose type could not be read as skipped, not as expired', async () => {
    const job = makeJob();
    mockTypeError = (_host, key) => (key === 'key:5' ? 'NOPERM no access' : undefined);
    await run(job);

    expect(job).toMatchObject({ keysTransferred: 23, keysSkipped: 1 });
    expect(job.logs.join('\n')).toContain('SKIP key:5: could not read its type: NOPERM no access');
  });

  it('does the same on a standalone source', async () => {
    const job = makeJob();
    for (const host of ['b', 'c']) moveSlots(host, 'a', [...nodeOf(host).slots]);
    mockTypeError = (_host, key) => (key === 'key:5' ? 'Command timed out' : undefined);
    await run(job, false);

    expect(job).toMatchObject({ keysTransferred: 23, keysSkipped: 1, progress: 100 });
  });

  it('stops while it waits to read the moved slots when the job is cancelled', async () => {
    const job = makeJob();
    during('b', () => {
      moveSlots('c', 'a', [...nodeOf('c').slots].slice(0, 4));
      setTimeout(() => {
        job.status = 'cancelled';
      }, 20);
    });
    await runCommandMigration({
      sourceConfig: source,
      targetConfig: target,
      sourceIsCluster: true,
      targetIsCluster: false,
      job,
      maxLogLines: 200,
      catchUpWaitMs: 60_000,
      failoverWaitMs: 0,
    });

    expect(job.progress).not.toBe(100);
    expect(mockTarget.size).toBeLessThan(24);
  });
});
