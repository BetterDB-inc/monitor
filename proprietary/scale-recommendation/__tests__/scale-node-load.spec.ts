import { cpuBusyOf, cpuSourceOf, evictedPerSecOf, readScaleNode } from '../scale-node-load';
import { slotCountOf, slotOwningPrimaries } from '../scale-node-reader';

type Sections = Record<string, Record<string, string>>;

const info = (cpu: Record<string, string>, server: Record<string, string> = {}): Sections => ({
  server: { run_id: 'r1', io_threads_active: '0', ...server },
  cpu,
  memory: { used_memory: '100', maxmemory: '1000', maxmemory_policy: 'noeviction' },
  stats: {
    instantaneous_ops_per_sec: '50',
    evicted_keys: '10',
    instantaneous_eventloop_cycles_per_sec: '2000',
    instantaneous_eventloop_duration_usec: '250',
  },
  clients: { connected_clients: '7' },
});

const at = (sections: Sections, ms: number) => readScaleNode(sections, ms);

describe('readScaleNode', () => {
  it('reads memory, clients, ops and the event-loop busy fraction', () => {
    const reading = at(info({ used_cpu_sys: '1', used_cpu_user: '1' }), 0);
    expect(reading).toMatchObject({
      usedMemory: 100,
      maxmemory: 1000,
      maxmemoryPolicy: 'noeviction',
      opsPerSec: 50,
      connectedClients: 7,
      eventLoopBusy: 0.5,
      ioThreadsActive: false,
    });
    const unread = info({ used_cpu_sys: '1', used_cpu_user: '1' });
    delete unread.memory.used_memory;
    expect(at(unread, 0).usedMemory).toBeNull();
  });
});

describe('the CPU source ladder', () => {
  const main = { used_cpu_sys_main_thread: '1', used_cpu_user_main_thread: '1' };
  const process = { used_cpu_sys: '3', used_cpu_user: '3' };

  it('prefers the active time of the main thread, with or without I/O threads', () => {
    const cpu = { ...process, ...main, used_active_time_main_thread: '2' };
    expect(cpuSourceOf(at(info(cpu), 0))).toBe('active_time');
    expect(cpuSourceOf(at(info(cpu, { io_threads_active: '1' }), 0))).toBe('active_time');
  });

  it('takes main-thread CPU time with I/O threads off', () => {
    expect(cpuSourceOf(at(info({ ...process, ...main }), 0))).toBe('main_thread');
  });

  it('falls back to process CPU time without the main-thread fields', () => {
    expect(cpuSourceOf(at(info(process), 0))).toBe('process');
  });

  it('has no source with I/O threads on and no active-time field', () => {
    expect(cpuSourceOf(at(info({ ...process, ...main }, { io_threads_active: '1' }), 0))).toBe(
      'none',
    );
  });

  it('reads the busy fraction of one core since the previous reading', () => {
    const before = at(
      info({ ...process, used_cpu_sys_main_thread: '10', used_cpu_user_main_thread: '5' }),
      0,
    );
    const after = at(
      info({ ...process, used_cpu_sys_main_thread: '40', used_cpu_user_main_thread: '20' }),
      60_000,
    );
    expect(cpuBusyOf(before, after)).toEqual({ cpuBusy: 0.75, cpuSource: 'main_thread' });
  });

  it('clamps to one core', () => {
    const before = at(info({ used_cpu_sys: '0', used_cpu_user: '0' }), 0);
    const after = at(info({ used_cpu_sys: '90', used_cpu_user: '90' }), 60_000);
    expect(cpuBusyOf(before, after).cpuBusy).toBe(1);
  });

  it('gives no reading on the first tick, after a restart, or when the source changed', () => {
    const now = at(info({ ...process, ...main }), 60_000);
    expect(cpuBusyOf(null, now).cpuBusy).toBeNull();
    const restarted = at(info({ ...process, ...main }, { run_id: 'r2' }), 0);
    expect(cpuBusyOf(restarted, now).cpuBusy).toBeNull();
    const processOnly = at(info(process), 0);
    expect(cpuBusyOf(processOnly, now).cpuBusy).toBeNull();
    const lower = at(info({ used_cpu_sys_main_thread: '99', used_cpu_user_main_thread: '0' }), 0);
    expect(cpuBusyOf(lower, now).cpuBusy).toBeNull();
  });

  it('reads the eviction rate as a delta', () => {
    const before = at(info(process), 0);
    const after = at({ ...info(process), stats: { evicted_keys: '130' } }, 60_000);
    expect(evictedPerSecOf(before, after)).toBe(2);
    expect(evictedPerSecOf(null, after)).toBeNull();
  });
});

describe('slot-owning primaries', () => {
  const node = (id: string, role: 'master' | 'replica', slots: number[][], state = 'healthy') =>
    ({ id, address: `${id}:6379@16379`, role, slots, configEpoch: 1, state, flags: [] }) as never;

  it('counts slots and leaves out replicas and primaries without slots', () => {
    expect(slotCountOf([[0, 99], [200]])).toBe(101);
    expect(
      slotOwningPrimaries([
        node('a', 'master', [[0, 8191]]),
        node('b', 'master', [[8192, 16383]]),
        node('c', 'replica', []),
        node('d', 'master', [], 'healthy'),
        node('e', 'master', [], 'failed'),
      ]),
    ).toEqual([
      {
        nodeId: 'a',
        shardId: 'a',
        address: 'a:6379',
        slotCount: 8192,
        failed: false,
        slotsKey: '0-8191',
      },
      {
        nodeId: 'b',
        shardId: 'b',
        address: 'b:6379',
        slotCount: 8192,
        failed: false,
        slotsKey: '8192-16383',
      },
    ]);
  });

  it('keeps a failed primary that still owns slots, so the shard count does not drop', () => {
    expect(
      slotOwningPrimaries([
        node('a', 'master', [[0, 8191]]),
        node('b', 'master', [[8192, 16383]], 'failed'),
      ]).map((primary) => [primary.nodeId, primary.failed]),
    ).toEqual([
      ['a', false],
      ['b', true],
    ]);
  });
});
