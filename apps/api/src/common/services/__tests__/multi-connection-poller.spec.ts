import { Logger } from '@nestjs/common';
import type { ConnectionStatus } from '@betterdb/shared';
import { ConnectionContext, MultiConnectionPoller } from '../multi-connection-poller';
import type { ConnectionRegistry } from '../../../connections/connection-registry.service';
import type { DatabasePort } from '../../interfaces/database-port.interface';

class TestPoller extends MultiConnectionPoller {
  protected readonly logger = new Logger('TestPoller');
  readonly polled: ConnectionContext[] = [];
  readonly removed: string[] = [];
  external = false;
  skipUnchanged = true;
  failNext = false;
  readonly failing = new Set<string>();
  sentinels = false;
  // When set, every poll waits on it, so a test can hold a tick in flight.
  gate: Promise<void> | null = null;

  protected getIntervalMs(): number {
    return 1000;
  }

  protected async pollConnection(ctx: ConnectionContext): Promise<void> {
    if (this.failNext || this.failing.has(ctx.connectionId)) {
      this.failNext = false;
      throw new Error('boom');
    }
    if (this.gate) {
      await this.gate;
    }
    this.polled.push(ctx);
  }

  protected onConnectionRemoved(connectionId: string): void {
    this.removed.push(connectionId);
  }

  protected supportsExternalConnections(): boolean {
    return this.external;
  }

  protected skipUnchangedSamples(): boolean {
    return this.skipUnchanged;
  }

  protected pollsSentinels(): boolean {
    return this.sentinels;
  }

  tickNow(): Promise<void> {
    return (this as unknown as { tick(): Promise<void> }).tick();
  }

  startNow(): void {
    (this as unknown as { start(): void }).start();
  }

  startAfterNow(gate: Promise<unknown>): void {
    (this as unknown as { startAfter(gate: Promise<unknown>): void }).startAfter(gate);
  }

  coveredIds(): string[] {
    return [...this.getPolledConnectionIds()].sort();
  }

  active(): boolean {
    return (this as unknown as { isPollingActive(): boolean }).isPollingActive();
  }
}

function status(id: string, connectionType: ConnectionStatus['connectionType']): ConnectionStatus {
  return { id, name: id, host: 'h', port: 6379, isConnected: true, connectionType } as ConnectionStatus;
}

function setup() {
  let statuses: ConnectionStatus[] = [status('d', 'direct'), status('e', 'external')];
  let version: number | null = 1;
  const clients: Record<string, Partial<DatabasePort>> = {
    d: {},
    e: { sampleVersion: () => version },
  };
  const registry = {
    list: () => statuses,
    get: (id: string) => clients[id],
  } as unknown as ConnectionRegistry;
  const poller = new TestPoller(registry);
  return {
    poller,
    setStatuses: (next: ConnectionStatus[]) => (statuses = next),
    setVersion: (next: number | null) => (version = next),
    polledIds: () => poller.polled.map((c) => c.connectionId),
  };
}

describe('MultiConnectionPoller external handling', () => {
  it('skips external connections unless the subclass opts in', async () => {
    const { poller, polledIds } = setup();
    await poller.tickNow();
    expect(polledIds()).toEqual(['d']);
    expect(poller.polled[0].connectionType).toBe('direct');
  });

  it('polls an opted-in external connection once per sample version', async () => {
    const { poller, polledIds, setVersion } = setup();
    poller.external = true;
    await poller.tickNow();
    await poller.tickNow();
    expect(polledIds()).toEqual(['d', 'e', 'd']);
    setVersion(2);
    await poller.tickNow();
    expect(polledIds()).toEqual(['d', 'e', 'd', 'd', 'e']);
    expect(poller.polled[1].connectionType).toBe('external');
  });

  it('polls every tick when skipUnchangedSamples is off', async () => {
    const { poller, polledIds } = setup();
    poller.external = true;
    poller.skipUnchanged = false;
    await poller.tickNow();
    await poller.tickNow();
    expect(polledIds().filter((id) => id === 'e')).toHaveLength(2);
  });

  it('never skips a null version', async () => {
    const { poller, polledIds, setVersion } = setup();
    poller.external = true;
    setVersion(null);
    await poller.tickNow();
    await poller.tickNow();
    expect(polledIds().filter((id) => id === 'e')).toHaveLength(2);
  });

  it('records the version only after a successful poll', async () => {
    const { poller, polledIds, setStatuses } = setup();
    poller.external = true;
    setStatuses([status('e', 'external')]);
    poller.failNext = true;
    await poller.tickNow();
    expect(polledIds()).toEqual([]);
    await poller.tickNow();
    expect(polledIds()).toEqual(['e']);
  });

  it('forgets the version when the connection is removed', async () => {
    const { poller, polledIds, setStatuses } = setup();
    poller.external = true;
    await poller.tickNow();
    setStatuses([status('d', 'direct')]);
    await poller.tickNow();
    expect(poller.removed).toEqual(['e']);
    setStatuses([status('d', 'direct'), status('e', 'external')]);
    await poller.tickNow();
    expect(polledIds().filter((id) => id === 'e')).toHaveLength(2);
  });
});

describe('MultiConnectionPoller failure logging', () => {
  it('logs a failure repeated on every tick once, and when polls succeed again', async () => {
    const { poller } = setup();
    const logger = (poller as unknown as { logger: Logger }).logger;
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const log = jest.spyOn(logger, 'log').mockImplementation(() => undefined);
    jest.spyOn(logger, 'debug').mockImplementation(() => undefined);
    poller.failing.add('d');
    await poller.tickNow();
    await poller.tickNow();
    await poller.tickNow();
    expect(warn.mock.calls.filter(([m]) => String(m).startsWith('Poll failed'))).toHaveLength(1);
    poller.failing.delete('d');
    await poller.tickNow();
    expect(log).toHaveBeenCalledWith('Polls of d (h:6379) succeed again');
    poller.failing.add('d');
    await poller.tickNow();
    expect(warn.mock.calls.filter(([m]) => String(m).startsWith('Poll failed'))).toHaveLength(2);
  });
});

describe('MultiConnectionPoller teardown', () => {
  it('ignores a start() that races after onModuleDestroy', async () => {
    jest.useFakeTimers();
    try {
      const { poller, polledIds } = setup();
      // Teardown latches the poller shut.
      await poller.onModuleDestroy();
      // A deferred start() arriving after close() must not re-arm the timer.
      poller.startNow();
      jest.advanceTimersByTime(5000); // well past the 1000ms interval
      expect(polledIds()).toEqual([]);
      expect(poller.active()).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('MultiConnectionPoller startAfter', () => {
  const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };

  it('starts only once the gate resolves', async () => {
    const { poller, polledIds } = setup();
    let open!: () => void;
    poller.startAfterNow(new Promise<void>((resolve) => (open = resolve)));
    await settle();
    expect(poller.active()).toBe(false);
    open();
    await settle();
    expect(poller.active()).toBe(true);
    expect(polledIds()).toEqual(['d']);
    await poller.onModuleDestroy();
  });

  it('starts even when the gate rejects', async () => {
    const { poller } = setup();
    poller.startAfterNow(Promise.reject(new Error('licence lookup failed')));
    await settle();
    expect(poller.active()).toBe(true);
    await poller.onModuleDestroy();
  });

  it('stays stopped when destroyed before the gate resolves', async () => {
    const { poller, polledIds } = setup();
    let open!: () => void;
    poller.startAfterNow(new Promise<void>((resolve) => (open = resolve)));
    await poller.onModuleDestroy();
    open();
    await settle();
    expect(poller.active()).toBe(false);
    expect(polledIds()).toEqual([]);
  });
});

describe('MultiConnectionPoller stalled polls', () => {
  class StallingPoller extends TestPoller {
    readonly stall = new Set<string>();
    release!: () => void;

    protected getPollTimeoutMs(): number {
      return 20;
    }

    protected async pollConnection(ctx: ConnectionContext): Promise<void> {
      if (this.stall.has(ctx.connectionId)) {
        await new Promise<void>((resolve) => (this.release = resolve));
      }
      await super.pollConnection(ctx);
    }
  }

  it('finishes the tick without a stalled connection and skips it until it settles', async () => {
    const statuses = [status('stuck', 'direct'), status('ok', 'direct')];
    const registry = { list: () => statuses, get: () => ({}) } as unknown as ConnectionRegistry;
    const poller = new StallingPoller(registry);
    poller.stall.add('stuck');

    await poller.tickNow();
    await poller.tickNow();
    expect(poller.polled.map((c) => c.connectionId)).toEqual(['ok', 'ok']);

    poller.stall.clear();
    poller.release();
    await new Promise((resolve) => setImmediate(resolve));
    await poller.tickNow();
    expect(poller.polled.map((c) => c.connectionId)).toEqual(['ok', 'ok', 'stuck', 'stuck', 'ok']);
  });

  it('cleans up again when a connection removed mid-poll finishes its poll', async () => {
    let statuses = [status('stuck', 'direct'), status('ok', 'direct')];
    const registry = { list: () => statuses, get: () => ({}) } as unknown as ConnectionRegistry;
    const poller = new StallingPoller(registry);
    poller.stall.add('stuck');

    await poller.tickNow();
    statuses = [status('ok', 'direct')];
    await poller.tickNow();
    expect(poller.removed).toEqual(['stuck']);

    poller.release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(poller.removed).toEqual(['stuck', 'stuck']);
  });
});

describe('MultiConnectionPoller sentinel handling', () => {
  function sentinelSetup(throwing = false) {
    const statuses = [status('d', 'direct'), status('s', 'direct')];
    const clients: Record<string, Partial<DatabasePort>> = {
      d: { getCapabilities: () => ({ isSentinel: false }) as never },
      s: {
        getCapabilities: () => {
          if (throwing) throw new Error('not yet');
          return { isSentinel: true } as never;
        },
      },
    };
    const registry = { list: () => statuses, get: (id: string) => clients[id] } as unknown as ConnectionRegistry;
    return new TestPoller(registry);
  }

  it('skips sentinel connections by default', async () => {
    const poller = sentinelSetup();
    await poller.tickNow();
    expect(poller.polled.map((c) => c.connectionId)).toEqual(['d']);
  });

  it('polls sentinel connections when the subclass opts in', async () => {
    const poller = sentinelSetup();
    poller.sentinels = true;
    await poller.tickNow();
    expect(poller.polled.map((c) => c.connectionId)).toEqual(['d', 's']);
  });

  it('polls a connection whose capabilities are unavailable', async () => {
    const poller = sentinelSetup(true);
    await poller.tickNow();
    expect(poller.polled.map((c) => c.connectionId)).toEqual(['d', 's']);
  });
});

describe('MultiConnectionPoller getPolledConnectionIds', () => {
  function coverageSetup() {
    let version = 1;
    const statuses: ConnectionStatus[] = [
      status('d', 'direct'),
      { ...status('down', 'direct'), isConnected: false },
      status('e', 'external'),
      status('s', 'direct'),
      status('f', 'direct'),
    ];
    const clients: Record<string, Partial<DatabasePort>> = {
      d: { getCapabilities: () => ({ isSentinel: false }) as never },
      down: {},
      e: { sampleVersion: () => version },
      s: { getCapabilities: () => ({ isSentinel: true }) as never },
      f: {},
    };
    const registry = { list: () => statuses, get: (id: string) => clients[id] } as unknown as ConnectionRegistry;
    const poller = new TestPoller(registry);
    poller.failing.add('f');
    return { poller, statuses, bumpVersion: () => version++ };
  }

  it('is empty before the first tick', () => {
    expect(coverageSetup().poller.coveredIds()).toEqual([]);
  });

  it('leaves out disconnected, external, sentinel and failing connections by default', async () => {
    const { poller } = coverageSetup();
    await poller.tickNow();
    expect(poller.coveredIds()).toEqual(['d']);
  });

  it('includes external and sentinel connections the subclass opts into', async () => {
    const { poller } = coverageSetup();
    poller.external = true;
    poller.sentinels = true;
    await poller.tickNow();
    expect(poller.coveredIds()).toEqual(['d', 'e', 's']);
  });

  it('keeps an unchanged external sample covered after a successful poll', async () => {
    const { poller } = coverageSetup();
    poller.external = true;
    await poller.tickNow();
    await poller.tickNow();
    expect(poller.polled.filter((c) => c.connectionId === 'e')).toHaveLength(1);
    expect(poller.coveredIds()).toContain('e');
  });

  it('never covers an external sample whose poll failed, even while unchanged', async () => {
    const { poller } = coverageSetup();
    poller.external = true;
    poller.failing.add('e');
    await poller.tickNow();
    await poller.tickNow();
    expect(poller.coveredIds()).not.toContain('e');
  });

  it('drops a connection once its poll starts failing and adds it back on success', async () => {
    const { poller } = coverageSetup();
    poller.failing.delete('f');
    await poller.tickNow();
    expect(poller.coveredIds()).toContain('f');
    poller.failing.add('f');
    await poller.tickNow();
    expect(poller.coveredIds()).not.toContain('f');
    poller.failing.delete('f');
    await poller.tickNow();
    expect(poller.coveredIds()).toContain('f');
  });

  it('drops a connection that disconnects', async () => {
    const { poller, statuses } = coverageSetup();
    await poller.tickNow();
    statuses[0] = { ...statuses[0], isConnected: false };
    await poller.tickNow();
    expect(poller.coveredIds()).toEqual([]);
  });

  it('keeps the previous set until a tick in flight has settled every poll', async () => {
    const { poller } = coverageSetup();
    await poller.tickNow();
    expect(poller.coveredIds()).toEqual(['d']);

    poller.failing.delete('f');
    let release!: () => void;
    poller.gate = new Promise<void>((resolve) => (release = resolve));
    const tick = poller.tickNow();
    await new Promise((resolve) => setImmediate(resolve));
    expect(poller.coveredIds()).toEqual(['d']);

    release();
    await tick;
    expect(poller.coveredIds()).toEqual(['d', 'f']);
  });
});

describe('MultiConnectionPoller slow lane', () => {
  class ScriptedPoller extends TestPoller {
    bound = 20;
    readonly started: string[] = [];
    readonly script = new Map<string, Array<() => Promise<void>>>();

    protected getPollTimeoutMs(): number {
      return this.bound;
    }

    protected async pollConnection(ctx: ConnectionContext): Promise<void> {
      this.started.push(ctx.connectionId);
      const next = this.script.get(ctx.connectionId)?.shift();
      if (next) {
        await next();
      }
      await super.pollConnection(ctx);
    }

    next(id: string, ...steps: Array<() => Promise<void>>): void {
      this.script.set(id, steps);
    }
  }

  const never = () => new Promise<void>(() => {});
  const after = (ms: number) => () => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const timeoutFailure = () => Promise.reject(new Error('INFO timed out after 5000ms'));
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  const build = (ids = ['slow', 'ok']) => {
    let statuses = ids.map((id) => status(id, 'direct'));
    const registry = { list: () => statuses, get: () => ({}) } as unknown as ConnectionRegistry;
    const poller = new ScriptedPoller(registry);
    return { poller, setIds: (next: string[]) => (statuses = next.map((id) => status(id, 'direct'))) };
  };

  const timed = async (run: () => Promise<void>): Promise<number> => {
    const startedAt = performance.now();
    await run();
    return performance.now() - startedAt;
  };

  it('does not wait again for a connection whose poll outlived the tick', async () => {
    const { poller } = build();
    let release!: () => void;
    poller.next('slow', () => new Promise<void>((resolve) => (release = resolve)), never);

    await poller.tickNow();
    release();
    await flush();
    poller.bound = 2000;

    expect(await timed(() => poller.tickNow())).toBeLessThan(500);
    expect(poller.started).toEqual(['slow', 'ok', 'slow', 'ok']);
  });

  it('does not wait again for a connection whose poll ended as the tick gave up on it', async () => {
    const { poller } = build();
    let release!: () => void;
    poller.next('slow', () => new Promise<void>((resolve) => (release = resolve)), never);
    const clockBehindTheTimer = jest.spyOn(performance, 'now').mockReturnValue(0);

    await poller.tickNow();
    release();
    await flush();
    clockBehindTheTimer.mockRestore();
    poller.bound = 2000;

    const waited = await Promise.race([
      poller.tickNow().then(() => false),
      flush().then(() => true),
    ]);
    expect(waited).toBe(false);
  });

  it('does not wait for a connection whose last poll failed with a timeout', async () => {
    const { poller } = build();
    poller.bound = 2000;
    poller.next('slow', timeoutFailure, never);

    await poller.tickNow();

    expect(await timed(() => poller.tickNow())).toBeLessThan(500);
    expect(poller.polled.map((c) => c.connectionId)).toEqual(['ok', 'ok']);
  });

  it('keeps waiting for a connection whose poll failed for another reason', async () => {
    const { poller } = build();
    poller.bound = 2000;
    poller.failing.add('slow');
    await poller.tickNow();
    poller.failing.clear();
    poller.next('slow', after(40));

    await poller.tickNow();

    expect(poller.polled.map((c) => c.connectionId)).toEqual(['ok', 'ok', 'slow']);
  });

  it('starts a poll of a slow connection on every tick', async () => {
    const { poller } = build(['slow']);
    poller.next('slow', timeoutFailure, timeoutFailure, timeoutFailure);

    await poller.tickNow();
    await flush();
    await poller.tickNow();
    await flush();
    await poller.tickNow();
    await flush();

    expect(poller.started).toEqual(['slow', 'slow', 'slow']);
  });

  it('waits for the connection again after one poll inside the bound', async () => {
    const { poller } = build();
    poller.bound = 2000;
    poller.next('slow', timeoutFailure, after(0), after(40));

    await poller.tickNow();
    await poller.tickNow();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(poller.polled.map((c) => c.connectionId)).toEqual(['ok', 'ok', 'slow']);

    await poller.tickNow();
    expect(poller.polled.map((c) => c.connectionId)).toEqual(['ok', 'ok', 'slow', 'ok', 'slow']);
  });

  it('leaves a slow connection out of the covered set until it is back in step', async () => {
    const { poller } = build();
    poller.bound = 2000;
    poller.next('slow', timeoutFailure, never);

    await poller.tickNow();
    await poller.tickNow();

    expect(poller.coveredIds()).toEqual(['ok']);
  });

  it('forgets a slow connection that is removed', async () => {
    const { poller, setIds } = build();
    poller.bound = 2000;
    poller.next('slow', timeoutFailure);
    await poller.tickNow();

    setIds(['ok']);
    await poller.tickNow();
    setIds(['slow', 'ok']);
    poller.next('slow', after(40));
    await poller.tickNow();

    expect(poller.polled.map((c) => c.connectionId)).toEqual(['ok', 'ok', 'ok', 'slow']);
  });
});
