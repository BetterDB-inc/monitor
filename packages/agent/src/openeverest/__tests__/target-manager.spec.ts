// Exercises the manager against a fake Kubernetes API (Instances, Secrets,
// the opt-in ConfigMap) and a fake OpenEverest. InstanceTarget is replaced by
// a stub: it is the orchestration that is under test here, not the agents.

const mockTargets: FakeTarget[] = [];

class FakeTarget {
  secret: string | null | undefined;
  stopped = false;
  settingsChanges = 0;

  constructor(readonly options: { ref: { cluster: string; namespace: string; instance: string }; clusterId?: string; fingerprintKey?: Buffer; pods?: { read(namespace: string): Promise<unknown[]> } }) {
    mockTargets.push(this);
  }

  get ref() {
    return this.options.ref;
  }

  setConnectionSecret(name: string | null): void {
    this.secret = name;
  }

  onSettingsChanged(): void {
    this.settingsChanges += 1;
  }

  status() {
    return { state: this.stopped ? 'off' : 'connecting', secretName: this.secret ?? null, tls: false, nodes: [] };
  }

  async stop(): Promise<void> {
    this.stopped = true;
  }
}

jest.mock('../instance-target', () => ({ InstanceTarget: FakeTarget }));

import { KubeApiError } from '../kube-client';
import { TargetManager, dashboardUrlFor } from '../target-manager';
import type { OpenEverestConfig } from '../config';

type Obj = { metadata: { name: string; namespace?: string; resourceVersion?: string; uid?: string; deletionTimestamp?: string }; [k: string]: unknown };

// Enough of the Kubernetes API for the manager: list, watch (held open until
// abort, events pushed by the test), get/post/put for the ConfigMap and the
// kube-system namespace, mergePatch for the settings Secret.
class FakeKube {
  namespace = 'everest-system';
  objects = new Map<string, Obj[]>();
  configMap: Obj | null = null;
  // Rendered by the chart; the manager only reads it.
  fingerprint: Obj | null = { metadata: { name: 'fingerprint' }, data: { key: Buffer.alloc(32, 5).toString('base64') } };
  kubeSystem: { uid?: string; failWith?: number | 'network'; failTimes?: number } = { uid: 'cluster-uid' };
  watchers = new Map<string, Array<(e: { type: string; object: Obj }) => void>>();
  patches: Array<{ path: string; body: unknown }> = [];
  removeFails = 0;

  private collection(path: string): string {
    return path.split('?')[0];
  }

  async get(path: string) {
    if (path === '/api/v1/namespaces/kube-system') {
      // failTimes bounds the failures; without it they never stop.
      const { failWith, failTimes } = this.kubeSystem;
      if (failWith !== undefined && (failTimes === undefined || failTimes > 0)) {
        if (failTimes !== undefined) this.kubeSystem.failTimes = failTimes - 1;
        if (failWith === 'network') throw new Error('ECONNRESET');
        throw new KubeApiError(failWith, path, 'fail');
      }
      return { metadata: { name: 'kube-system', uid: this.kubeSystem.uid } };
    }
    if (path.endsWith('/secrets/fingerprint')) {
      if (!this.fingerprint) throw new KubeApiError(404, path, 'not found');
      return JSON.parse(JSON.stringify(this.fingerprint));
    }
    if (path.endsWith('/configmaps/targets')) {
      if (!this.configMap) throw new KubeApiError(404, path, 'not found');
      return JSON.parse(JSON.stringify(this.configMap));
    }
    const items = this.objects.get(this.collection(path)) ?? [];
    const selector = /fieldSelector=metadata.name%3D([^&]+)/.exec(path);
    const filtered = selector ? items.filter((o) => o.metadata.name === decodeURIComponent(selector[1])) : items;
    return { metadata: { resourceVersion: '1' }, items: filtered };
  }

  async post(path: string, body: Obj) {
    if (path.endsWith('/configmaps')) {
      this.configMap = { ...body, metadata: { ...body.metadata, resourceVersion: '1' } };
      return this.configMap;
    }
    const items = this.objects.get(this.collection(path)) ?? [];
    items.push(body);
    this.objects.set(this.collection(path), items);
    return body;
  }

  async put(path: string, body: Obj) {
    if (this.removeFails > 0 && Object.keys((body.data as Record<string, string>) ?? {}).length < Object.keys((this.configMap?.data as Record<string, string>) ?? {}).length) {
      this.removeFails -= 1;
      throw new KubeApiError(500, path, 'etcd unavailable');
    }
    this.configMap = { ...body, metadata: { ...body.metadata, resourceVersion: String(Number(body.metadata.resourceVersion ?? '1') + 1) } };
    return this.configMap;
  }

  async mergePatch(path: string, body: unknown) {
    this.patches.push({ path, body });
    return body;
  }

  watch(path: string, _rv: string | undefined, onEvent: (e: { type: string; object: Obj }) => void, signal: AbortSignal): Promise<void> {
    const key = this.collection(path);
    const list = this.watchers.get(key) ?? [];
    list.push(onEvent);
    this.watchers.set(key, list);
    return new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
  }

  emit(path: string, type: 'ADDED' | 'MODIFIED' | 'DELETED', object: Obj): void {
    for (const fn of this.watchers.get(path) ?? []) fn({ type, object });
  }

  enabledKeys(): string[] {
    return Object.keys((this.configMap?.data as Record<string, string>) ?? {});
  }
}

const INSTANCES = '/apis/core.openeverest.io/v1alpha1/instances';
const SECRETS = '/api/v1/namespaces/everest-system/secrets';

function instance(namespace: string, name: string, secret = `${name}-conn`): Obj {
  return {
    metadata: { name, namespace, resourceVersion: '1' },
    spec: { providerRef: { name: 'valkey' } },
    status: { phase: 'Provisioned', connectionSecretRef: { name: secret } },
  };
}

function config(overrides: Partial<OpenEverestConfig> = {}): OpenEverestConfig {
  return {
    pluginName: 'betterdb',
    port: 8080,
    uiDir: '/ui',
    everestApiUrl: 'http://everest',
    settingsSecret: 'settings',
    targetsConfigMap: 'targets',
    fingerprintSecret: 'fingerprint',
    watchNamespaces: [],
    localCluster: 'main',
    rediscoverIntervalMs: 60_000,
    readPods: true,
    ...overrides,
  };
}

function build(kube: FakeKube, overrides: Partial<OpenEverestConfig> = {}, everestStatus = 200) {
  const everest = {
    checkConnectionAccess: jest.fn(async () => (everestStatus === 200 ? { ok: true } : { ok: false, status: everestStatus, reason: `status ${everestStatus}` })),
  };
  const logs: string[] = [];
  const manager = new TargetManager({ config: config(overrides), kube: kube as never, everest: everest as never, log: (m) => logs.push(m), maxBackoffMs: 1 });
  return { manager, everest, logs };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

const ORDERS = { cluster: 'main', namespace: 'db', instance: 'orders' };

const IN_CLUSTER_URL = 'ws://betterdb-monitor.betterdb.svc:3001/api/agent/ws';

function settingsSecret(stringData: Record<string, string>, resourceVersion = '1'): Obj {
  return { metadata: { name: 'settings', namespace: 'everest-system', resourceVersion }, stringData };
}

function withSettings(kube: FakeKube, stringData: Record<string, string>): FakeKube {
  kube.objects.set(SECRETS, [settingsSecret(stringData)]);
  return kube;
}

beforeEach(() => {
  mockTargets.length = 0;
});

describe('TargetManager opt-ins', () => {
  it('hands every target the key from the fingerprint Secret, the same across restarts', async () => {
    const kube = new FakeKube();
    kube.objects.set(INSTANCES, [instance('db', 'orders'), instance('db', 'sessions')]);
    kube.configMap = { metadata: { name: 'targets', resourceVersion: '1' }, data: { main__db__orders: '{}', main__db__sessions: '{}' } };
    const first = build(kube).manager;
    await first.start();
    await flush();
    await first.stop();
    const restarted = build(kube).manager;
    await restarted.start();
    await flush();

    const keys = mockTargets.map((t) => t.options.fingerprintKey?.toString('hex'));
    expect(keys).toHaveLength(4);
    expect(new Set(keys)).toEqual(new Set([Buffer.alloc(32, 5).toString('hex')]));
    await restarted.stop();
  });

  it('hands every target the one reader of pods, so the instances of a namespace share a read', async () => {
    const kube = new FakeKube();
    kube.objects.set(INSTANCES, [instance('db', 'orders'), instance('db', 'sessions')]);
    kube.configMap = { metadata: { name: 'targets', resourceVersion: '1' }, data: { main__db__orders: '{}', main__db__sessions: '{}' } };
    const { manager } = build(kube);
    await manager.start();
    await flush();
    const list = jest.spyOn(kube, 'get');

    const [orders, sessions] = mockTargets.map((t) => t.options.pods);
    expect(orders).toBeDefined();
    expect(sessions).toBe(orders);
    await Promise.all([orders?.read('db'), sessions?.read('db')]);
    expect(list.mock.calls.filter(([path]) => path.startsWith('/api/v1/namespaces/db/pods'))).toHaveLength(1);

    // Each rediscovery reads them again.
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    await orders?.read('db');
    now.mockRestore();
    expect(list.mock.calls.filter(([path]) => path.startsWith('/api/v1/namespaces/db/pods'))).toHaveLength(2);
    await manager.stop();
  });

  it('gives the targets a reader that never asks for pods when BETTERDB_READ_PODS is off', async () => {
    const kube = new FakeKube();
    kube.objects.set(INSTANCES, [instance('db', 'orders')]);
    kube.configMap = { metadata: { name: 'targets', resourceVersion: '1' }, data: { main__db__orders: '{}' } };
    const { manager } = build(kube, { readPods: false });
    await manager.start();
    await flush();
    const list = jest.spyOn(kube, 'get');

    expect(await mockTargets[0].options.pods?.read('db')).toEqual([]);
    expect(list).not.toHaveBeenCalled();
    await manager.stop();
  });

  it('prunes opt-ins whose Instance no longer exists once the informers have listed', async () => {
    const kube = new FakeKube();
    kube.objects.set(INSTANCES, [instance('db', 'orders')]);
    kube.configMap = { metadata: { name: 'targets', resourceVersion: '1' }, data: { main__db__orders: '{}', main__db__gone: '{}' } };
    const { manager, logs } = build(kube);

    await manager.start();
    await flush();

    expect(manager.status(ORDERS).enabled).toBe(true);
    expect(manager.status({ ...ORDERS, instance: 'gone' }).enabled).toBe(false);
    expect(kube.enabledKeys()).toEqual(['main__db__orders']);
    expect(logs.some((l) => l.includes('main/db/gone no longer exists'))).toBe(true);
    await manager.stop();
  });

  it('drops the opt-in when the Instance is deleted while enabled', async () => {
    const kube = new FakeKube();
    kube.objects.set(INSTANCES, [instance('db', 'orders')]);
    kube.configMap = { metadata: { name: 'targets', resourceVersion: '1' }, data: { main__db__orders: '{}' } };
    const { manager } = build(kube);
    await manager.start();
    await flush();
    const target = mockTargets[0];
    expect(target.secret).toBe('orders-conn');

    kube.emit(INSTANCES, 'DELETED', instance('db', 'orders'));
    await flush();

    expect(target.stopped).toBe(true);
    expect(kube.enabledKeys()).toEqual([]);
    expect(manager.status(ORDERS).enabled).toBe(false);
    await manager.stop();
  });

  it('stops the agents and keeps the map and ConfigMap consistent when the ConfigMap write fails', async () => {
    const kube = new FakeKube();
    kube.objects.set(INSTANCES, [instance('db', 'orders')]);
    kube.configMap = { metadata: { name: 'targets', resourceVersion: '1' }, data: { main__db__orders: '{}' } };
    const { manager } = build(kube);
    await manager.start();
    await flush();
    const first = mockTargets[0];
    kube.removeFails = 1;

    await expect(manager.disable(ORDERS, 'Bearer x')).rejects.toThrow('etcd unavailable');

    expect(first.stopped).toBe(true);
    expect(manager.status(ORDERS).enabled).toBe(true);
    expect(kube.enabledKeys()).toEqual(['main__db__orders']);
    expect(mockTargets).toHaveLength(2);
    expect(mockTargets[1].stopped).toBe(false);

    await manager.disable(ORDERS, 'Bearer x');
    expect(manager.status(ORDERS).enabled).toBe(false);
    expect(kube.enabledKeys()).toEqual([]);
    await manager.stop();
  });

  it('runs a disable and an enable of the same instance one after the other, so map and ConfigMap agree', async () => {
    const kube = new FakeKube();
    kube.objects.set(INSTANCES, [instance('db', 'orders')]);
    kube.configMap = { metadata: { name: 'targets', resourceVersion: '1' }, data: { main__db__orders: '{}' } };
    const { manager } = build(kube);
    await manager.start();
    await flush();
    kube.removeFails = 1;

    // The disable's ConfigMap write fails and rolls back; the enable that was
    // issued meanwhile must not interleave with that rollback.
    const disabling = manager.disable(ORDERS, 'Bearer x').catch((err: Error) => err);
    const enabling = manager.enable(ORDERS, 'Bearer x');
    expect(await disabling).toBeInstanceOf(Error);
    await enabling;

    expect(manager.status(ORDERS).enabled).toBe(true);
    expect(kube.enabledKeys()).toEqual(['main__db__orders']);
    expect(mockTargets.filter((t) => !t.stopped)).toHaveLength(1);

    await Promise.all([manager.disable(ORDERS, 'Bearer x'), manager.disable(ORDERS, 'Bearer x')]);
    expect(manager.status(ORDERS).enabled).toBe(false);
    expect(kube.enabledKeys()).toEqual([]);
    expect(mockTargets.every((t) => t.stopped)).toBe(true);
    await manager.stop();
  });

  it('lets an opt-in be disabled when the instance is gone and /connection answers 404, once the informers have listed', async () => {
    const kube = new FakeKube();
    kube.configMap = { metadata: { name: 'targets', resourceVersion: '1' }, data: { main__db__orders: '{}' } };
    const { manager, everest } = build(kube, {}, 404);
    // Before start(): nothing listed yet, so "gone" cannot be trusted.
    await expect(manager.disable(ORDERS, 'Bearer x')).rejects.toMatchObject({ status: 503 });
    expect(kube.enabledKeys()).toEqual(['main__db__orders']);

    await manager.start();
    // The initial list prunes the orphan on its own; re-add an opt-in to disable by hand.
    await flush();
    kube.configMap = { metadata: { name: 'targets', resourceVersion: '9' }, data: { main__db__orders: '{}' } };
    const view = await manager.disable(ORDERS, 'Bearer x');

    expect(view.enabled).toBe(false);
    expect(kube.enabledKeys()).toEqual([]);
    expect(everest.checkConnectionAccess).toHaveBeenCalled();
    await manager.stop();
  });

  it('does not take a 404 as "gone" for a namespace it does not watch', async () => {
    const kube = new FakeKube();
    kube.configMap = { metadata: { name: 'targets', resourceVersion: '1' }, data: {} };
    const { manager } = build(kube, { watchNamespaces: ['databases'] }, 404);
    await manager.start();
    await flush();

    await expect(manager.disable({ cluster: 'main', namespace: 'elsewhere', instance: 'x' }, 'Bearer x')).rejects.toMatchObject({ status: 404 });
    await manager.stop();
  });

  it('still refuses to disable a present instance when the check fails', async () => {
    const kube = new FakeKube();
    kube.objects.set(INSTANCES, [instance('db', 'orders')]);
    kube.configMap = { metadata: { name: 'targets', resourceVersion: '1' }, data: { main__db__orders: '{}' } };
    const { manager } = build(kube, {}, 403);
    await manager.start();
    await flush();

    await expect(manager.disable(ORDERS, 'Bearer x')).rejects.toMatchObject({ status: 403 });
    expect(manager.status(ORDERS).enabled).toBe(true);
    await manager.stop();
  });
});

describe('TargetManager cluster id', () => {
  it('retries transient failures and starts targets only once the id is known', async () => {
    const kube = new FakeKube();
    kube.kubeSystem = { uid: 'cluster-uid', failWith: 'network', failTimes: 2 };
    kube.objects.set(INSTANCES, [instance('db', 'orders')]);
    kube.configMap = { metadata: { name: 'targets', resourceVersion: '1' }, data: { main__db__orders: '{}' } };
    const { manager, logs } = build(kube);

    await manager.start();

    expect(mockTargets[0].options.clusterId).toBe('cluster-uid');
    expect(logs.filter((l) => l.includes('retrying')).length).toBe(2);
    await manager.stop();
  });

  it('falls back loudly to the cluster name when kube-system is forbidden', async () => {
    const kube = new FakeKube();
    kube.kubeSystem = { failWith: 403 };
    kube.configMap = { metadata: { name: 'targets', resourceVersion: '1' }, data: { main__db__orders: '{}' } };
    const { manager, logs } = build(kube);

    await manager.start();

    expect(mockTargets[0].options.clusterId).toBeUndefined();
    expect(logs.some((l) => l.startsWith('WARNING') && l.includes('403'))).toBe(true);
    await manager.stop();
  });
});

describe('TargetManager settings', () => {
  it('treats a Secret without a token as inheriting the environment token', async () => {
    const kube = new FakeKube();
    kube.objects.set(SECRETS, [{ metadata: { name: 'settings', namespace: 'everest-system', resourceVersion: '1' }, stringData: { url: 'wss://from-secret/agent/ws' } }]);
    const { manager } = build(kube, { fallbackSettings: { url: 'wss://env/agent/ws', token: 'env-token' } });

    await manager.start();
    await flush();

    expect(manager.settings()).toMatchObject({ url: 'wss://from-secret/agent/ws', tokenSet: true, source: 'secret' });
    await manager.stop();
  });

  it('derives the dashboard URL from the agent URL when the Secret has no dashboardUrl', async () => {
    const kube = withSettings(new FakeKube(), { url: IN_CLUSTER_URL, token: 'tok' });
    const { manager } = build(kube);

    await manager.start();
    await flush();

    expect(manager.settings().dashboardUrl).toBe('http://betterdb-monitor.betterdb.svc:3001/');
    expect(manager.settings().dashboardUrlSource).toBe('derived');
    expect(manager.status(ORDERS).dashboardUrl).toBe('http://betterdb-monitor.betterdb.svc:3001/');
    await manager.stop();
  });

  it('reports no dashboard URL source while BetterDB is not configured', async () => {
    const { manager } = build(new FakeKube());

    await manager.start();
    await flush();

    expect(manager.settings()).toMatchObject({ dashboardUrl: null, dashboardUrlSource: 'none' });
    await manager.stop();
  });

  it('serves the dashboardUrl from the Secret in the settings and every status', async () => {
    const kube = withSettings(new FakeKube(), { url: IN_CLUSTER_URL, token: 'tok', dashboardUrl: 'http://localhost:13001' });
    const { manager } = build(kube);

    await manager.start();
    await flush();

    expect(manager.settings().dashboardUrl).toBe('http://localhost:13001/');
    expect(manager.settings().dashboardUrlSource).toBe('configured');
    expect(manager.status(ORDERS).dashboardUrl).toBe('http://localhost:13001/');
    await manager.stop();
  });

  it.each([
    'javascript:alert(1)',
    'ftp://monitor.example/',
    'monitor.example',
    'not a url',
    'https://admin:secret@monitor.example/',
  ])(
    'ignores a dashboardUrl that is not a plain http(s) URL (%s), logs it and falls back to the derived URL',
    async (dashboardUrl) => {
      const kube = withSettings(new FakeKube(), { url: IN_CLUSTER_URL, token: 'tok', dashboardUrl });
      const { manager, logs } = build(kube);

      await manager.start();
      await flush();

      expect(manager.settings().dashboardUrl).toBe('http://betterdb-monitor.betterdb.svc:3001/');
      expect(manager.settings().dashboardUrlSource).toBe('rejected');
      expect(manager.status(ORDERS).dashboardUrl).toBe('http://betterdb-monitor.betterdb.svc:3001/');
      expect(logs.some((line) => line.includes('dashboardUrl') && line.includes('ignored'))).toBe(true);
      expect(logs.some((line) => line.includes(dashboardUrl))).toBe(false);
      await manager.stop();
    },
  );

  it('picks up a changed dashboardUrl without restarting the agents', async () => {
    const kube = withSettings(new FakeKube(), { url: IN_CLUSTER_URL, token: 'tok' });
    kube.objects.set(INSTANCES, [instance('db', 'orders')]);
    kube.configMap = { metadata: { name: 'targets', resourceVersion: '1' }, data: { main__db__orders: '{}' } };
    const { manager } = build(kube);
    await manager.start();
    await flush();
    const before = mockTargets[0].settingsChanges;

    kube.emit(SECRETS, 'MODIFIED', settingsSecret({ url: IN_CLUSTER_URL, token: 'tok', dashboardUrl: 'https://monitor.example' }, '2'));
    await flush();

    expect(manager.status(ORDERS).dashboardUrl).toBe('https://monitor.example/');
    expect(mockTargets[0].settingsChanges).toBe(before);
    await manager.stop();
  });

  it('serves BETTERDB_DASHBOARD_URL from the environment when there is no Secret', async () => {
    const { manager } = build(new FakeKube(), {
      fallbackSettings: { url: IN_CLUSTER_URL, token: 'env-token', dashboardUrl: 'http://localhost:13001/' },
      fallbackDashboard: { dashboardUrl: 'http://localhost:13001/' },
    });

    await manager.start();
    await flush();

    expect(manager.settings()).toMatchObject({ dashboardUrl: 'http://localhost:13001/', dashboardUrlSource: 'configured', source: 'env' });
    expect(manager.status(ORDERS).dashboardUrl).toBe('http://localhost:13001/');
    await manager.stop();
  });

  it('logs a rejected BETTERDB_DASHBOARD_URL and reports it in the settings', async () => {
    const { manager, logs } = build(new FakeKube(), {
      fallbackSettings: { url: IN_CLUSTER_URL, token: 'env-token', dashboardUrlRejected: true },
      fallbackDashboard: { dashboardUrlRejected: true },
    });

    await manager.start();
    await flush();

    expect(manager.settings()).toMatchObject({ dashboardUrl: 'http://betterdb-monitor.betterdb.svc:3001/', dashboardUrlSource: 'rejected' });
    expect(logs.some((line) => line.includes('BETTERDB_DASHBOARD_URL') && line.includes('ignored'))).toBe(true);
    await manager.stop();
  });

  it('lets a Secret without dashboardUrl inherit the environment one', async () => {
    const kube = withSettings(new FakeKube(), { url: 'wss://monitor.example/api/agent/ws', token: 'tok' });
    const { manager } = build(kube, {
      fallbackSettings: { url: IN_CLUSTER_URL, token: 'env-token', dashboardUrl: 'http://localhost:13001/' },
      fallbackDashboard: { dashboardUrl: 'http://localhost:13001/' },
    });

    await manager.start();
    await flush();

    expect(manager.settings()).toMatchObject({ dashboardUrl: 'http://localhost:13001/', dashboardUrlSource: 'configured', source: 'secret' });
    await manager.stop();
  });

  it('uses BETTERDB_DASHBOARD_URL when the Secret holds the URL and token and no environment ones are set', async () => {
    const kube = withSettings(new FakeKube(), { url: 'wss://monitor.example/api/agent/ws', token: 'tok' });
    const { manager } = build(kube, { fallbackDashboard: { dashboardUrl: 'http://localhost:13001/' } });

    await manager.start();
    await flush();

    expect(manager.settings()).toMatchObject({ dashboardUrl: 'http://localhost:13001/', dashboardUrlSource: 'configured', source: 'secret' });
    await manager.stop();
  });

  it('does not restart the agents when a Secret adds only dashboardUrl to the environment settings', async () => {
    const kube = new FakeKube();
    kube.objects.set(INSTANCES, [instance('db', 'orders')]);
    kube.configMap = { metadata: { name: 'targets', resourceVersion: '1' }, data: { main__db__orders: '{}' } };
    const { manager } = build(kube, { fallbackSettings: { url: IN_CLUSTER_URL, token: 'env-token' } });
    await manager.start();
    await flush();
    const before = mockTargets[0].settingsChanges;

    kube.emit(SECRETS, 'ADDED', settingsSecret({ dashboardUrl: 'https://monitor.example' }));
    await flush();

    expect(manager.settings()).toMatchObject({ dashboardUrl: 'https://monitor.example/', source: 'secret' });
    expect(mockTargets[0].settingsChanges).toBe(before);
    await manager.stop();
  });

  it('still restarts the agents when the agent URL changes', async () => {
    const kube = withSettings(new FakeKube(), { url: IN_CLUSTER_URL, token: 'tok', dashboardUrl: 'https://monitor.example' });
    kube.objects.set(INSTANCES, [instance('db', 'orders')]);
    kube.configMap = { metadata: { name: 'targets', resourceVersion: '1' }, data: { main__db__orders: '{}' } };
    const { manager } = build(kube);
    await manager.start();
    await flush();
    const before = mockTargets[0].settingsChanges;

    kube.emit(SECRETS, 'MODIFIED', settingsSecret({ url: 'wss://monitor.example/api/agent/ws', token: 'tok', dashboardUrl: 'https://monitor.example' }, '2'));
    await flush();

    expect(mockTargets[0].settingsChanges).toBe(before + 1);
    expect(manager.status(ORDERS).dashboardUrl).toBe('https://monitor.example/');
    await manager.stop();
  });
});

describe('dashboardUrlFor', () => {
  it('maps a ws:// agent URL to the http:// root of the same host and port', () => {
    expect(dashboardUrlFor('ws://betterdb-monitor.betterdb.svc:3001/api/agent/ws')).toBe('http://betterdb-monitor.betterdb.svc:3001/');
  });

  it('maps a wss:// agent URL to the https:// root of the same host', () => {
    expect(dashboardUrlFor('wss://acme.app.betterdb.com/agent/ws')).toBe('https://acme.app.betterdb.com/');
  });

  it('returns null for a URL it cannot parse', () => {
    expect(dashboardUrlFor('not a url')).toBeNull();
  });
});

describe('TargetManager fingerprint key', () => {
  it('fails the start without the key Secret, so the start is retried rather than tags going untagged', async () => {
    const kube = new FakeKube();
    kube.fingerprint = null;
    const { manager } = build(kube);

    await expect(manager.start()).rejects.toThrow(/does not exist/);
    expect(mockTargets).toHaveLength(0);
  });
});
