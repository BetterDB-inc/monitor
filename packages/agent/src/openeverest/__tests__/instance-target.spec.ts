// Drives one InstanceTarget with a fake Kubernetes API (the connection
// Secret), a fake Valkey (discovery) and a fake Agent, to check the reconcile
// loop's timing: wake-ups during a reconcile, prompt stop, node metadata
// refresh and bounded start concurrency.

type Gate = { promise: Promise<void>; open: () => void };
const gate = (): Gate => {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
};

const agentState = {
  starts: [] as FakeAgent[],
  startGate: null as Gate | null,
  inFlight: 0,
  maxInFlight: 0,
};

class FakeAgent {
  stopped = false;
  cloudError: string | undefined;
  constructor(readonly config: { valkeyHost: string; valkeyPort: number; clusterReplica?: boolean; readOnly?: boolean; fingerprintKey?: Buffer; identity: { node: string; nodeName?: string; role?: 'primary' | 'replica'; memoryLimitBytes?: number } }) {}
  async start(): Promise<void> {
    agentState.starts.push(this);
    agentState.inFlight += 1;
    agentState.maxInFlight = Math.max(agentState.maxInFlight, agentState.inFlight);
    if (agentState.startGate) await agentState.startGate.promise;
    agentState.inFlight -= 1;
  }
  async stop(): Promise<void> {
    this.stopped = true;
  }
  getStatus() {
    return {
      valkeyConnected: !this.stopped,
      cloudConnected: !this.stopped && this.cloudError === undefined,
      valkeyVersion: '9.0.6',
      cluster: true,
      ...(this.cloudError !== undefined ? { cloudError: this.cloudError } : {}),
    };
  }
}

jest.mock('../../agent', () => ({ Agent: FakeAgent }));

const valkeyState = { shards: [] as unknown[], shardsError: null as Error | null };

jest.mock('iovalkey', () => ({
  __esModule: true,
  default: jest.fn(() => ({
    on: jest.fn(),
    connect: jest.fn().mockResolvedValue(undefined),
    disconnect: jest.fn(),
    call: jest.fn(async (command: string, sub?: string) => {
      if (command === 'INFO' && sub === 'cluster') return 'cluster_enabled:1';
      if (command === 'CLUSTER' && sub === 'SHARDS') {
        if (valkeyState.shardsError) throw valkeyState.shardsError;
        return valkeyState.shards;
      }
      throw new Error(`unexpected ${command} ${sub}`);
    }),
  })),
}));

// A node dialled by IP is looked up by reverse DNS for its pod name; none answers here.
jest.mock('dns', () => ({ promises: { reverse: jest.fn(async () => []) } }));

import { InstanceTarget, POD_WAIT_MS } from '../instance-target';
import { KubeApiError } from '../kube-client';
import { PodReader, POD_READ_FORBIDDEN_RETRY_MS } from '../pod-memory';

const SECRET = {
  metadata: { name: 'orders-conn', namespace: 'db', resourceVersion: '1' },
  stringData: { host: 'valkey-orders.db.svc', port: '6379', username: 'default', password: 'p' },
};

// The pods of the instance's namespace, or the error their list answers with,
// after `delayMs` when the API is slow to answer.
const podState = { pods: [] as unknown[], error: null as Error | null, lists: 0, delayMs: 0 };

function valkeyPod(index: number, memory?: string) {
  return {
    metadata: { name: `valkey-orders-${index}`, namespace: 'db' },
    spec: { containers: [{ name: 'valkey', ports: [{ containerPort: 6379 }], ...(memory ? { resources: { limits: { memory } } } : {}) }] },
    status: { phase: 'Running', podIP: `10.0.0.${index}` },
  };
}

class FakeKube {
  namespace = 'everest-system';
  async get(path: string) {
    if (path.startsWith('/api/v1/namespaces/db/pods')) {
      podState.lists += 1;
      if (podState.delayMs) await new Promise((resolve) => setTimeout(resolve, podState.delayMs));
      if (podState.error) throw podState.error;
      return { metadata: {}, items: podState.pods };
    }
    return { metadata: { resourceVersion: '1' }, items: [SECRET] };
  }
  watch(_path: string, _rv: string | undefined, _onEvent: unknown, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
  }
}

function shard(id: string, role: 'master' | 'replica', index: number) {
  const host = `valkey-orders-${index}.valkey-orders.db.svc`;
  return ['slots', [0, 100], 'nodes', [['id', id, 'port', 6379, 'ip', `10.0.0.${index}`, 'endpoint', host, 'hostname', host, 'role', role, 'health', 'online']]];
}

// A primary that announces no hostname, so it is dialled at its IP: the address changes with the pod.
function moved(id: string, index: number, ip: string) {
  return ['slots', [0, 100], 'nodes', [['id', id, 'port', 6379, 'ip', ip, 'endpoint', ip, 'role', 'master', 'health', 'online']]];
}

// As the manager builds it: a read is reused for a little under one rediscovery.
const podReader = (kube: FakeKube, enabled = true) => new PodReader(kube as never, { enabled, reuseMs: 54_000 });

function build(options: { startConcurrency?: number; fingerprintKey?: Buffer; pods?: PodReader; instance?: string } = {}) {
  const logs: string[] = [];
  const kube = new FakeKube();
  const { instance = 'orders', pods = podReader(kube), ...rest } = options;
  const target = new InstanceTarget({
    ref: { cluster: 'main', namespace: 'db', instance },
    kube: kube as never,
    pods,
    settings: () => ({ url: 'ws://monitor/api/agent/ws', token: 't' }),
    rediscoverIntervalMs: 60_000,
    log: (m) => logs.push(m),
    ...rest,
  });
  return { target, logs };
}

// Lets the informer list, the reconcile run and any pending microtasks settle.
const settle = async () => {
  for (let i = 0; i < 20; i++) await jest.advanceTimersByTimeAsync(0);
};

beforeEach(() => {
  jest.useFakeTimers();
  agentState.starts = [];
  agentState.startGate = null;
  agentState.inFlight = 0;
  agentState.maxInFlight = 0;
  valkeyState.shards = [shard('aaa', 'master', 0)];
  valkeyState.shardsError = null;
  podState.pods = [];
  podState.error = null;
  podState.lists = 0;
  podState.delayMs = 0;
});

afterEach(() => {
  jest.useRealTimers();
});

describe('InstanceTarget node agents', () => {
  it('starts every node read-only with the fingerprint key of the plugin, never one derived from the password', async () => {
    valkeyState.shards = [shard('aaa', 'master', 0), shard('bbb', 'master', 1)];
    const key = Buffer.alloc(32, 9);
    const { target } = build({ fingerprintKey: key });
    target.setConnectionSecret('orders-conn');
    await settle();

    expect(agentState.starts).toHaveLength(2);
    for (const agent of agentState.starts) {
      expect(agent.config.readOnly).toBe(true);
      expect(agent.config.fingerprintKey).toBe(key);
    }
    await target.stop();
  });
});

describe('InstanceTarget pod memory limits', () => {
  const MI = 2 ** 20;
  const limitsSent = () => agentState.starts.filter((a) => !a.stopped).map((a) => [a.config.identity.node, a.config.identity.memoryLimitBytes]);

  it('sends the limit of each node\'s pod in its identity, and none for a pod without one', async () => {
    valkeyState.shards = [shard('aaa', 'master', 0), shard('bbb', 'master', 1)];
    podState.pods = [valkeyPod(0, '768Mi'), valkeyPod(1)];
    const { target } = build();
    target.setConnectionSecret('orders-conn');
    await settle();

    expect(limitsSent()).toEqual([['aaa', 768 * MI], ['bbb', undefined]]);
    expect('memoryLimitBytes' in agentState.starts[1].config.identity).toBe(false);
    await target.stop();
  });

  it('reads the pods once per rediscovery, and keeps the agents while nothing changed', async () => {
    podState.pods = [valkeyPod(0, '768Mi')];
    const { target } = build();
    target.setConnectionSecret('orders-conn');
    await settle();
    expect(podState.lists).toBe(1);

    await jest.advanceTimersByTimeAsync(60_000);
    await settle();

    expect(podState.lists).toBe(2);
    expect(agentState.starts).toHaveLength(1);
    expect(agentState.starts[0].stopped).toBe(false);
    await target.stop();
  });

  it('sends a new hello when the pod was resized, or lost its limit', async () => {
    podState.pods = [valkeyPod(0, '768Mi')];
    const { target } = build();
    target.setConnectionSecret('orders-conn');
    await settle();

    podState.pods = [valkeyPod(0, '1Gi')];
    await jest.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(agentState.starts[0].stopped).toBe(true);
    expect(limitsSent()).toEqual([['aaa', 2 ** 30]]);

    podState.pods = [valkeyPod(0)];
    await jest.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(limitsSent()).toEqual([['aaa', undefined]]);
    await target.stop();
  });

  it.each([
    ['the permission to read pods is missing', new KubeApiError(403, '/api/v1/namespaces/db/pods', 'forbidden'), /Kubernetes API 403/],
    ['the API does not answer in time', new Error('Kubernetes API: no answer within 10s on GET /api/v1/namespaces/db/pods'), /no answer within 10s/],
  ])('monitors without a limit when %s, and says so once', async (_label, error, logged) => {
    podState.error = error;
    const { target, logs } = build();
    target.setConnectionSecret('orders-conn');
    await settle();

    expect(target.status().state).toBe('monitoring');
    expect(limitsSent()).toEqual([['aaa', undefined]]);

    await jest.advanceTimersByTimeAsync(60_000);
    await settle();
    await jest.advanceTimersByTimeAsync(60_000);
    await settle();

    expect(agentState.starts).toHaveLength(1);
    expect(logs.filter((line) => /memory limits/.test(line))).toHaveLength(1);
    expect(logs.filter((line) => logged.test(line))).toHaveLength(1);
    await target.stop();
  });

  it('keeps the limit and the agent through a failed read, and logs a new cause again', async () => {
    podState.pods = [valkeyPod(0, '768Mi')];
    const { target, logs } = build();
    target.setConnectionSecret('orders-conn');
    await settle();

    podState.error = new Error('socket hang up');
    await jest.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(agentState.starts).toHaveLength(1);
    expect(agentState.starts[0].stopped).toBe(false);

    podState.error = null;
    await jest.advanceTimersByTimeAsync(60_000);
    await settle();
    podState.error = new Error('socket hang up');
    await jest.advanceTimersByTimeAsync(60_000);
    await settle();

    expect(agentState.starts).toHaveLength(1);
    expect(logs.filter((line) => /socket hang up/.test(line))).toHaveLength(2);
    await target.stop();
  });

  it('keeps the limit and the agent of a node whose pod is not there for a moment', async () => {
    podState.pods = [valkeyPod(0, '768Mi')];
    const { target } = build();
    target.setConnectionSecret('orders-conn');
    await settle();

    // Its pod is being replaced: finished, and then not listed.
    podState.pods = [{ ...valkeyPod(0, '768Mi'), status: { phase: 'Failed', podIP: '10.0.0.0' } }];
    await jest.advanceTimersByTimeAsync(60_000);
    await settle();
    podState.pods = [];
    await jest.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(agentState.starts).toHaveLength(1);
    expect(agentState.starts[0].stopped).toBe(false);

    podState.pods = [valkeyPod(0, '1Gi')];
    await jest.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(agentState.starts).toHaveLength(2);
    expect(limitsSent()).toEqual([['aaa', 2 ** 30]]);
    await target.stop();
  });

  it('uses a read another instance made since, but reads anew for a node that moved', async () => {
    valkeyState.shards = [moved('aaa', 0, '10.0.0.0')];
    podState.pods = [valkeyPod(0, '768Mi')];
    const pods = podReader(new FakeKube());
    const orders = build({ pods });
    const carts = build({ pods, instance: 'carts' });
    orders.target.setConnectionSecret('orders-conn');
    await settle();
    await jest.advanceTimersByTimeAsync(30_000);
    carts.target.setConnectionSecret('orders-conn');
    await settle();
    expect(podState.lists).toBe(2);

    // The read of carts is 30 s old.
    await jest.advanceTimersByTimeAsync(30_000);
    await settle();
    expect(podState.lists).toBe(2);
    await jest.advanceTimersByTimeAsync(30_000);
    await settle();
    expect(podState.lists).toBe(3);

    podState.pods = [{ ...valkeyPod(0, '4Gi'), status: { phase: 'Running', podIP: '10.0.0.9' } }];
    valkeyState.shards = [moved('aaa', 0, '10.0.0.9')];
    await jest.advanceTimersByTimeAsync(30_000);
    await settle();
    expect(podState.lists).toBe(4);
    expect(limitsSent()).toEqual([['aaa', 768 * MI], ['aaa', 4 * 2 ** 30]]);
    await orders.target.stop();
    await carts.target.stop();
  });

  it('says once which pod has a limit it cannot read, and sends the others', async () => {
    valkeyState.shards = [shard('aaa', 'master', 0), shard('bbb', 'master', 1)];
    podState.pods = [valkeyPod(0, '1Kb'), valkeyPod(1, '1288490188800m')];
    const { target, logs } = build();
    target.setConnectionSecret('orders-conn');
    await settle();
    await jest.advanceTimersByTimeAsync(60_000);
    await settle();

    expect(limitsSent()).toEqual([['aaa', undefined], ['bbb', 1288490189]]);
    expect(logs.filter((line) => /memory limit of/.test(line))).toEqual(['[db/orders] could not read the memory limit of valkey-orders-0 ("1Kb"); it is not sent to BetterDB']);
    await target.stop();
  });

  it('reads the pods once for the instances of a namespace, on each rediscovery', async () => {
    podState.pods = [valkeyPod(0, '768Mi')];
    const pods = podReader(new FakeKube());
    const orders = build({ pods });
    const carts = build({ pods, instance: 'carts' });
    orders.target.setConnectionSecret('orders-conn');
    carts.target.setConnectionSecret('orders-conn');
    await settle();

    expect(podState.lists).toBe(1);
    expect(limitsSent()).toEqual([['aaa', 768 * MI], ['aaa', 768 * MI]]);

    await jest.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(podState.lists).toBe(2);
    await orders.target.stop();
    await carts.target.stop();
  });

  it('reads the pods anew for nodes it starts afresh, not a read from before', async () => {
    podState.pods = [valkeyPod(0, '768Mi')];
    const { target } = build();
    target.setConnectionSecret('orders-conn');
    await settle();

    podState.pods = [valkeyPod(0, '1Gi')];
    await jest.advanceTimersByTimeAsync(20_000);
    target.onSettingsChanged();
    await settle();

    expect(podState.lists).toBe(2);
    expect(limitsSent()).toEqual([['aaa', 2 ** 30]]);
    await target.stop();
  });

  it('never asks for the pods when it is told not to read them, and logs nothing of it', async () => {
    podState.pods = [valkeyPod(0, '768Mi')];
    const { target, logs } = build({ pods: podReader(new FakeKube(), false) });
    target.setConnectionSecret('orders-conn');
    await settle();
    await jest.advanceTimersByTimeAsync(60_000);
    await settle();

    expect(podState.lists).toBe(0);
    expect(target.status().state).toBe('monitoring');
    expect(limitsSent()).toEqual([['aaa', undefined]]);
    expect(logs.filter((line) => /memory limit/.test(line))).toEqual([]);
    await target.stop();
  });

  it('asks again only after a quarter of an hour once the read was refused', async () => {
    podState.error = new KubeApiError(403, '/api/v1/namespaces/db/pods', 'forbidden');
    const { target } = build();
    target.setConnectionSecret('orders-conn');
    await settle();
    for (let i = 0; i < 10; i++) {
      await jest.advanceTimersByTimeAsync(60_000);
      await settle();
    }
    expect(podState.lists).toBe(1);

    // The permission was granted: the next read after the wait sends the limit.
    podState.error = null;
    podState.pods = [valkeyPod(0, '768Mi')];
    await jest.advanceTimersByTimeAsync(POD_READ_FORBIDDEN_RETRY_MS - 10 * 60_000);
    await settle();
    expect(podState.lists).toBe(2);
    expect(limitsSent()).toEqual([['aaa', 768 * MI]]);
    await target.stop();
  });

  it('gives a node that moved no limit while the pods cannot be read: the old pod\'s is not the new one\'s', async () => {
    valkeyState.shards = [shard('aaa', 'master', 0), shard('bbb', 'master', 1)];
    podState.pods = [valkeyPod(0, '768Mi'), valkeyPod(1, '768Mi')];
    const { target } = build();
    target.setConnectionSecret('orders-conn');
    await settle();

    // The permission is taken away, then the instance is scaled up: aaa's pod comes back at a new address.
    podState.error = new KubeApiError(403, '/api/v1/namespaces/db/pods', 'forbidden');
    podState.pods = [{ ...valkeyPod(0, '4Gi'), status: { phase: 'Running', podIP: '10.0.0.9' } }, valkeyPod(1, '768Mi')];
    valkeyState.shards = [moved('aaa', 0, '10.0.0.9'), shard('bbb', 'master', 1)];
    await jest.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(limitsSent()).toEqual([['bbb', 768 * MI], ['aaa', undefined]]);

    // Back at the first address it still has none: that limit was the old pod's.
    valkeyState.shards = [shard('aaa', 'master', 0), shard('bbb', 'master', 1)];
    await jest.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(limitsSent()).toEqual([['bbb', 768 * MI], ['aaa', undefined]]);
    await target.stop();
  });

  it('keeps the limits through a change of settings while the pods cannot be read, and starts each agent once', async () => {
    valkeyState.shards = [shard('aaa', 'master', 0), shard('bbb', 'master', 1)];
    podState.pods = [valkeyPod(0, '768Mi'), valkeyPod(1, '1Gi')];
    const { target } = build();
    target.setConnectionSecret('orders-conn');
    await settle();

    podState.error = new Error('socket hang up');
    await jest.advanceTimersByTimeAsync(20_000);
    target.onSettingsChanged();
    await settle();
    expect(agentState.starts).toHaveLength(4);
    expect(limitsSent()).toEqual([['aaa', 768 * MI], ['bbb', 2 ** 30]]);

    podState.error = null;
    await jest.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(agentState.starts).toHaveLength(4);
    await target.stop();
  });

  it('uses a read that takes longer than it waits as soon as it is there, and calls it no failure', async () => {
    podState.pods = [valkeyPod(0, '768Mi')];
    podState.delayMs = 5_000;
    const { target, logs } = build();
    target.setConnectionSecret('orders-conn');
    await settle();
    await jest.advanceTimersByTimeAsync(POD_WAIT_MS);
    await settle();
    expect(limitsSent()).toEqual([['aaa', undefined]]);

    await jest.advanceTimersByTimeAsync(5_000 - POD_WAIT_MS);
    await settle();
    expect(limitsSent()).toEqual([['aaa', 768 * MI]]);
    expect(podState.lists).toBe(1);

    // Later reads are as slow: the agent stays, and a resize is still seen.
    await jest.advanceTimersByTimeAsync(70_000);
    await settle();
    expect(agentState.starts).toHaveLength(2);
    podState.pods = [valkeyPod(0, '1Gi')];
    await jest.advanceTimersByTimeAsync(70_000);
    await settle();
    expect(limitsSent()).toEqual([['aaa', 2 ** 30]]);
    expect(logs.filter((line) => /memory limit/.test(line))).toEqual([]);
    await target.stop();
  });

  it('logs a read that fails after it stopped waiting, once', async () => {
    podState.delayMs = 10_000;
    podState.error = new Error('Kubernetes API: no answer within 10s on GET /api/v1/namespaces/db/pods');
    const { target, logs } = build();
    target.setConnectionSecret('orders-conn');
    await settle();
    for (let i = 0; i < 4; i++) {
      await jest.advanceTimersByTimeAsync(60_000);
      await settle();
    }

    expect(target.status().state).toBe('monitoring');
    expect(agentState.starts).toHaveLength(1);
    expect(logs.filter((line) => /memory limits/.test(line))).toHaveLength(1);
    expect(logs.filter((line) => /no answer within 10s/.test(line))).toHaveLength(1);
    await target.stop();
  });

  it('follows a failover within seconds when the pod read does not answer', async () => {
    podState.pods = [valkeyPod(0, '768Mi')];
    const { target } = build();
    target.setConnectionSecret('orders-conn');
    await settle();

    podState.delayMs = 10_000;
    podState.error = new Error('Kubernetes API: no answer within 10s on GET /api/v1/namespaces/db/pods');
    valkeyState.shards = [shard('aaa', 'replica', 0)];
    await jest.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(agentState.starts).toHaveLength(1);

    await jest.advanceTimersByTimeAsync(POD_WAIT_MS);
    await settle();
    expect(agentState.starts).toHaveLength(2);
    expect(agentState.starts[1].config.identity).toMatchObject({ role: 'replica', memoryLimitBytes: 768 * MI });
    await target.stop();
  });
});

describe('InstanceTarget status', () => {
  it('reports that it is waiting when the instance has no connection Secret yet', () => {
    const { target } = build();
    expect(target.status().state).toBe('off');

    target.setConnectionSecret(null);

    expect(target.status()).toMatchObject({ state: 'connecting', error: expect.stringContaining('waiting for the instance') });
  });

  it('surfaces a cloud-side error from the agents, as a whole when every node has it', async () => {
    valkeyState.shards = [shard('aaa', 'master', 0), shard('bbb', 'master', 1)];
    const { target } = build();
    target.setConnectionSecret('orders-conn');
    await settle();
    expect(target.status().state).toBe('monitoring');

    (agentState.starts[0] as FakeAgent & { cloudError?: string }).cloudError = 'BetterDB server too old: identified agents need Monitor 0.57.0';
    let status = target.status();
    expect(status.state).toBe('monitoring');
    expect(status.error).toMatch(/1 of 2 nodes not streaming: BetterDB server too old/);
    expect(status.nodes.filter((n) => n.error).map((n) => n.cloudConnected)).toEqual([false]);

    (agentState.starts[1] as FakeAgent & { cloudError?: string }).cloudError = 'BetterDB server too old: identified agents need Monitor 0.57.0';
    status = target.status();
    expect(status.state).toBe('error');
    expect(status.error).toMatch(/too old/);
    await target.stop();
  });
});

describe('InstanceTarget reconcile loop', () => {
  it('serves a wake-up that arrives during a reconcile right after it, not after the next interval', async () => {
    const { target } = build();
    agentState.startGate = gate();
    target.setConnectionSecret('orders-conn');
    await settle();
    expect(agentState.starts).toHaveLength(1);

    target.onSettingsChanged();
    agentState.startGate.open();
    agentState.startGate = null;
    await settle();

    // A second agent came up with the new settings without the 60s timer firing.
    expect(agentState.starts).toHaveLength(2);
    expect(agentState.starts[0].stopped).toBe(true);
    expect(agentState.starts[1].stopped).toBe(false);
    await target.stop();
  });

  it('stops promptly when stop() lands in the middle of a reconcile', async () => {
    const { target } = build();
    agentState.startGate = gate();
    target.setConnectionSecret('orders-conn');
    await settle();

    const stopping = target.stop();
    agentState.startGate.open();
    agentState.startGate = null;
    await settle();
    await stopping;

    expect(agentState.starts).toHaveLength(1);
    expect(agentState.starts[0].stopped).toBe(true);
    expect(target.status().state).toBe('off');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('restarts a node\'s agent as a replica after a failover at the same address, so READONLY is sent', async () => {
    const { target } = build();
    target.setConnectionSecret('orders-conn');
    await settle();
    expect(target.status().nodes.map((n) => n.role)).toEqual(['primary']);
    expect(agentState.starts[0].config.clusterReplica).toBe(false);

    valkeyState.shards = [shard('aaa', 'replica', 0)];
    await jest.advanceTimersByTimeAsync(60_000);
    await settle();

    expect(target.status().nodes.map((n) => n.role)).toEqual(['replica']);
    expect(agentState.starts).toHaveLength(2);
    expect(agentState.starts[0].stopped).toBe(true);
    expect(agentState.starts[1].config.clusterReplica).toBe(true);
    await target.stop();
  });

  it('sends each node\'s role in its identity and a new hello with the swapped role after a failover', async () => {
    valkeyState.shards = [shard('aaa', 'master', 0), shard('bbb', 'replica', 1)];
    const { target } = build();
    target.setConnectionSecret('orders-conn');
    await settle();
    expect(agentState.starts.map((a) => [a.config.identity.node, a.config.identity.role])).toEqual([['aaa', 'primary'], ['bbb', 'replica']]);

    valkeyState.shards = [shard('aaa', 'replica', 0), shard('bbb', 'master', 1)];
    await jest.advanceTimersByTimeAsync(60_000);
    await settle();

    expect(agentState.starts.slice(0, 2).every((a) => a.stopped)).toBe(true);
    expect(agentState.starts.slice(2).map((a) => [a.config.identity.node, a.config.identity.role])).toEqual([['aaa', 'replica'], ['bbb', 'primary']]);
    await target.stop();
  });

  it('keeps streaming nodes and stays monitoring through a failed rediscovery', async () => {
    const { target } = build();
    target.setConnectionSecret('orders-conn');
    await settle();
    expect(target.status().state).toBe('monitoring');

    valkeyState.shardsError = new Error('LOADING server is loading');
    await jest.advanceTimersByTimeAsync(60_000);
    await settle();

    const status = target.status();
    expect(status.state).toBe('monitoring');
    expect(status.error).toMatch(/node discovery failed/);
    expect(agentState.starts).toHaveLength(1);
    expect(agentState.starts[0].stopped).toBe(false);
    await target.stop();
  });

  it('starts node agents a few at a time rather than one after another', async () => {
    valkeyState.shards = Array.from({ length: 6 }, (_, i) => shard(`node${i}`, 'master', i));
    const { target } = build({ startConcurrency: 3 });
    agentState.startGate = gate();
    target.setConnectionSecret('orders-conn');
    await settle();

    expect(agentState.inFlight).toBe(3);
    agentState.startGate.open();
    agentState.startGate = null;
    await settle();

    expect(agentState.starts).toHaveLength(6);
    expect(agentState.maxInFlight).toBe(3);
    expect(target.status().state).toBe('monitoring');
    expect(target.status().nodes).toHaveLength(6);
    await target.stop();
  });
});
