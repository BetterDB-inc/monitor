import type { ScaleCpuSource } from '@betterdb/shared';

type InfoSections = Record<string, Record<string, string> | undefined>;

// The INFO fields one sample needs, read from one primary at one moment. CPU fields are
// cumulative seconds since the process started.
export interface ScaleNodeReading {
  at: number;
  activeTimeMain: number | null;
  mainThreadCpu: number | null;
  processCpu: number | null;
  ioThreadsActive: boolean;
  evictedKeys: number | null;
  // Null when INFO did not carry a readable used_memory.
  usedMemory: number | null;
  maxmemory: number;
  maxmemoryPolicy: string;
  opsPerSec: number;
  connectedClients: number;
  eventLoopBusy: number | null;
  // Restarts reset every counter; a new run id means the deltas are not comparable.
  runId: string | null;
}

const field = (sections: InfoSections, name: string): string | undefined => {
  for (const section of Object.values(sections)) {
    const value = section?.[name];
    if (value !== undefined) return value;
  }
  return undefined;
};

const finiteOrNull = (value: string | undefined): number | null => {
  if (value === undefined || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const sumOrNull = (a: number | null, b: number | null): number | null =>
  a === null || b === null ? null : a + b;

export function readScaleNode(sections: InfoSections, at: number): ScaleNodeReading {
  const num = (name: string) => finiteOrNull(field(sections, name));
  const cycles = num('instantaneous_eventloop_cycles_per_sec');
  const duration = num('instantaneous_eventloop_duration_usec');
  return {
    at,
    activeTimeMain: num('used_active_time_main_thread'),
    mainThreadCpu: sumOrNull(num('used_cpu_sys_main_thread'), num('used_cpu_user_main_thread')),
    processCpu: sumOrNull(num('used_cpu_sys'), num('used_cpu_user')),
    ioThreadsActive: field(sections, 'io_threads_active') === '1',
    evictedKeys: num('evicted_keys'),
    usedMemory: num('used_memory'),
    maxmemory: num('maxmemory') ?? 0,
    maxmemoryPolicy: field(sections, 'maxmemory_policy') ?? 'unknown',
    opsPerSec: num('instantaneous_ops_per_sec') ?? 0,
    connectedClients: num('connected_clients') ?? 0,
    eventLoopBusy:
      cycles === null || duration === null ? null : clampShare((cycles * duration) / 1_000_000),
    runId: field(sections, 'run_id') ?? null,
  };
}

function clampShare(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * The CPU source ladder. Each primary reports the best signal it has:
 * 1. `used_active_time_main_thread` (Valkey 9.1 and later), which stays honest with I/O
 *    threads on;
 * 2. main-thread CPU time, when I/O threads are off;
 * 3. whole-process CPU time, when I/O threads are off and the main-thread fields are
 *    missing (not Linux, or Redis before 6.2).
 * With I/O threads on and no active-time field, CPU time reads near 100% while the node
 * has room (busy-waiting), so there is no source.
 */
export function cpuSourceOf(reading: ScaleNodeReading): ScaleCpuSource {
  if (reading.activeTimeMain !== null) return 'active_time';
  if (reading.ioThreadsActive) return 'none';
  if (reading.mainThreadCpu !== null) return 'main_thread';
  if (reading.processCpu !== null) return 'process';
  return 'none';
}

function counterOf(reading: ScaleNodeReading, source: ScaleCpuSource): number | null {
  switch (source) {
    case 'active_time':
      return reading.activeTimeMain;
    case 'main_thread':
      return reading.mainThreadCpu;
    case 'process':
      return reading.processCpu;
    case 'none':
      return null;
  }
}

function comparable(previous: ScaleNodeReading | null, current: ScaleNodeReading): boolean {
  if (!previous || current.at <= previous.at) return false;
  return previous.runId === null || current.runId === null || previous.runId === current.runId;
}

/** Fraction of one core used since the previous reading, from the best source. */
export function cpuBusyOf(
  previous: ScaleNodeReading | null,
  current: ScaleNodeReading,
): { cpuBusy: number | null; cpuSource: ScaleCpuSource } {
  const cpuSource = cpuSourceOf(current);
  if (cpuSource === 'none' || !previous || !comparable(previous, current)) {
    return { cpuBusy: null, cpuSource };
  }
  // A source that changed between readings (I/O threads switched on or off) gives no
  // delta this tick.
  if (cpuSourceOf(previous) !== cpuSource) return { cpuBusy: null, cpuSource };
  const before = counterOf(previous, cpuSource);
  const now = counterOf(current, cpuSource);
  if (before === null || now === null || now < before) return { cpuBusy: null, cpuSource };
  const seconds = (current.at - previous.at) / 1000;
  return { cpuBusy: clampShare((now - before) / seconds), cpuSource };
}

export function evictedPerSecOf(
  previous: ScaleNodeReading | null,
  current: ScaleNodeReading,
): number | null {
  if (!previous || !comparable(previous, current)) return null;
  if (previous.evictedKeys === null || current.evictedKeys === null) return null;
  const delta = current.evictedKeys - previous.evictedKeys;
  if (delta < 0) return null;
  return delta / ((current.at - previous.at) / 1000);
}
