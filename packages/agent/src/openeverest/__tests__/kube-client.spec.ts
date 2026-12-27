import * as http from 'http';
import type * as https from 'https';
import type { AddressInfo } from 'net';
import { Informer, KubeClient, KubeObject } from '../kube-client';

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void };
const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};

const item = (name: string, rv = '1'): KubeObject => ({ metadata: { name, namespace: 'db', resourceVersion: rv } });

describe('Informer', () => {
  it('delivers nothing from a LIST that resolves after stop()', async () => {
    const list = deferred<{ metadata: { resourceVersion: string }; items: KubeObject[] }>();
    const seenSignals: AbortSignal[] = [];
    const client = {
      get: jest.fn((_path: string, signal?: AbortSignal) => {
        if (signal) seenSignals.push(signal);
        return list.promise;
      }),
      watch: jest.fn(),
    };
    const changes: string[] = [];
    const informer = new Informer<KubeObject>({ client: client as unknown as KubeClient, path: '/api/v1/namespaces/db/secrets', onChange: (key) => changes.push(key) });

    informer.start();
    const stopping = informer.stop();
    list.resolve({ metadata: { resourceVersion: '1' }, items: [item('a')] });
    await stopping;

    expect(changes).toEqual([]);
    expect(informer.items()).toEqual([]);
    expect(client.watch).not.toHaveBeenCalled();
    expect(seenSignals[0]?.aborted).toBe(true);
  });

  it('lists, watches and diffs: changed objects once, deletions as null, relists against the cache', async () => {
    let onEvent: ((e: { type: string; object: KubeObject }) => void) | null = null;
    const watchClosed = deferred<void>();
    const lists = [
      { metadata: { resourceVersion: '1' }, items: [item('a'), item('b')] },
      { metadata: { resourceVersion: '5' }, items: [item('a', '3')] },
    ];
    // Only the first watch stream ends on its own (as a server-side timeout
    // would); later ones stay open until stop(), or the loop would relist
    // without pause.
    let watches = 0;
    const client = {
      get: jest.fn(async () => lists.shift() ?? { metadata: { resourceVersion: '9' }, items: [item('a', '3')] }),
      watch: jest.fn((_p: string, _rv: string, handler: typeof onEvent, signal: AbortSignal) => {
        onEvent = handler;
        const first = watches++ === 0;
        return new Promise<void>((resolve) => {
          if (first) watchClosed.promise.then(resolve);
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      }),
    };
    const changes: Array<[string, string | null]> = [];
    const informer = new Informer<KubeObject>({
      client: client as unknown as KubeClient,
      path: '/x',
      onChange: (key, obj) => changes.push([key, obj?.metadata.resourceVersion ?? null]),
      maxBackoffMs: 1,
    });

    informer.start();
    await new Promise((r) => setImmediate(r));
    expect(changes).toEqual([['db/a', '1'], ['db/b', '1']]);

    onEvent!({ type: 'MODIFIED', object: item('a', '2') });
    onEvent!({ type: 'MODIFIED', object: item('a', '2') });
    onEvent!({ type: 'DELETED', object: item('b') });
    expect(changes.slice(2)).toEqual([['db/a', '2'], ['db/b', null]]);

    // The stream ends; the relist sees a newer "a" and nothing else.
    watchClosed.resolve();
    await new Promise((r) => setTimeout(r, 5));
    expect(changes.slice(4)).toEqual([['db/a', '3']]);

    await informer.stop();
  });

  it('relists after a LIST that timed out', async () => {
    let lists = 0;
    const client = {
      get: jest.fn(async () => {
        if (lists++ === 0) throw new Error('Kubernetes API: no answer within 0s');
        return { metadata: { resourceVersion: '1' }, items: [item('a')] };
      }),
      watch: jest.fn(
        (_p: string, _rv: string, _handler: unknown, signal: AbortSignal) =>
          new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => resolve(), { once: true });
          }),
      ),
    };
    const synced = deferred<void>();
    const onSynced = jest.fn(() => synced.resolve());
    const logs: string[] = [];
    const informer = new Informer<KubeObject>({
      client: client as unknown as KubeClient,
      path: '/x',
      onChange: () => undefined,
      onSynced,
      log: (message) => logs.push(message),
      maxBackoffMs: 1,
    });

    informer.start();
    await synced.promise;
    expect(client.get).toHaveBeenCalledTimes(2);
    expect(onSynced).toHaveBeenCalledTimes(1);
    expect(informer.items()).toEqual([item('a')]);
    expect(logs).toEqual([expect.stringContaining('no answer within')]);

    await informer.stop();
  });
});

describe('KubeClient', () => {
  const SECRETS = '/api/v1/namespaces/db/secrets';

  async function withServer(
    handler: http.RequestListener,
    run: (client: KubeClient) => Promise<void>,
  ): Promise<void> {
    const server = http.createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      await run(
        new KubeClient({
          server: `http://127.0.0.1:${port}`,
          token: 't',
          namespace: 'db',
          timeoutMs: 100,
        }),
      );
    } finally {
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
    }
  }

  it('fails a GET that gets no answer, after timeoutMs', async () => {
    await withServer(
      () => undefined,
      async (client) => {
        await expect(client.get(SECRETS)).rejects.toThrow(/no answer within .* on GET \/api\/v1/);
      },
    );
  });

  it('fails a GET whose answer stops halfway, after timeoutMs', async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"items":[');
      },
      async (client) => {
        await expect(client.get(SECRETS)).rejects.toThrow(/no answer within/);
      },
    );
  });

  it('sends the bearer token and parses the JSON answer', async () => {
    let authorization: string | undefined;
    await withServer(
      (req, res) => {
        authorization = req.headers.authorization;
        res.end('{"items":[]}');
      },
      async (client) => {
        await expect(client.get(SECRETS)).resolves.toEqual({ items: [] });
      },
    );
    expect(authorization).toBe('Bearer t');
  });

  it('does not time out a watch that is quiet, also on a reused keep-alive socket', async () => {
    const ports: Array<number | undefined> = [];
    await withServer(
      (req, res) => {
        ports.push(req.socket.remotePort);
        if (req.url?.includes('watch=true')) {
          res.writeHead(200);
          res.flushHeaders();
        } else {
          res.end('{"items":[]}');
        }
      },
      async (client) => {
        await client.get(SECRETS);
        // The socket goes back to the agent's pool a tick after the answer ends.
        await new Promise((r) => setImmediate(r));
        const controller = new AbortController();
        const watch = client.watch(SECRETS, '1', () => undefined, controller.signal);
        const quiet = new Promise((r) => setTimeout(() => r('pending'), 300));
        await expect(Promise.race([watch, quiet])).resolves.toBe('pending');
        controller.abort();
        await expect(watch).resolves.toBeUndefined();
      },
    );
    // Same client port twice: the watch did run on the socket that had the GET's timeout.
    expect(ports).toHaveLength(2);
    expect(ports[1]).toBe(ports[0]);
  });

  it('verifies the API server certificate even with NODE_TLS_REJECT_UNAUTHORIZED=0', () => {
    const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      const client = new KubeClient({
        server: 'https://127.0.0.1:6443',
        token: 't',
        ca: 'x',
        namespace: 'db',
      });
      const { agent } = client as unknown as { agent: https.Agent };
      expect(agent.options.rejectUnauthorized).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
    }
  });
});
