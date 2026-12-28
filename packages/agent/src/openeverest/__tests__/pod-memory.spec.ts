import {
  nodeMemoryLimits,
  parseMemoryQuantity,
  podMemoryLimit,
  podOf,
  Pod,
  PodReader,
  POD_READ_FAILED_RETRY_MS,
  POD_READ_FORBIDDEN_RETRY_MS,
  POD_READ_TIMEOUT_MS,
} from '../pod-memory';
import { KubeApiError } from '../kube-client';
import type { DiscoveredNode } from '../cluster-discovery';

const MI = 2 ** 20;

function pod(name: string, ip: string, spec: Pod['spec'], phase = 'Running'): Pod {
  return { metadata: { name, namespace: 'db' }, spec, status: { phase, podIP: ip, podIPs: [{ ip }] } };
}

const container = (name: string, memory?: string, port?: number) => ({
  name,
  ...(port !== undefined ? { ports: [{ containerPort: port }] } : {}),
  ...(memory !== undefined ? { resources: { limits: { memory } } } : {}),
});

const node = (over: Partial<DiscoveredNode> = {}): DiscoveredNode => ({ id: 'aaa', host: '10.0.0.5', port: 6379, role: 'primary', ...over });

describe('parseMemoryQuantity', () => {
  it.each([
    ['768Mi', 768 * MI],
    ['1Gi', 2 ** 30],
    ['512Ki', 512 * 1024],
    ['2Ti', 2 ** 41],
    ['1k', 1000],
    ['500M', 500e6],
    ['1G', 1e9],
    ['805306368', 805306368],
    ['1e9', 1e9],
    ['1E9', 1e9],
    ['12e+6', 12e6],
    ['1.5Gi', 1.5 * 2 ** 30],
    ['.5Gi', 2 ** 29],
    ['0.001Ei', 1152921504606847],
    ['0.001E', 1e15],
    ['1e-3', 1],
    ['1500e-3', 2],
    ['+1Gi', 2 ** 30],
    [805306368, 805306368],
  ])('reads %p as %p bytes', (raw, bytes) => {
    expect(parseMemoryQuantity(raw)).toBe(bytes);
  });

  it('rounds a fraction of a byte up, as Kubernetes does', () => {
    expect(parseMemoryQuantity('1.5')).toBe(2);
    expect(parseMemoryQuantity('0.1Ki')).toBe(103);
    expect(parseMemoryQuantity('500m')).toBe(1);
  });

  // The API server writes a limit that is not a whole number of bytes this way.
  it.each([
    ['1.2Gi', '1288490188800m', 1288490189],
    ['1.0001Gi', '1073849198182400u', 1073849199],
    ['2.3Gi', '2469606195200m', 2469606196],
    ['100Gi in milli', '107374182400000m', 100 * 2 ** 30],
    ['a nano quantity past what a double holds', '1073741824000000001n', 2 ** 30 + 1],
    ['a whole nano quantity', '1073741824000000000n', 2 ** 30],
  ])('reads %s, stored as %s, as %p bytes', (_label, raw, bytes) => {
    expect(parseMemoryQuantity(raw)).toBe(bytes);
  });

  it.each([
    ['zero', '0'],
    ['zero in milli', '0m'],
    ['a power of ten out of range', '1e400'],
    ['a negative amount', '-1Gi'],
    ['an unknown suffix', '1Kb'],
    ['an upper-case kilo, which Kubernetes does not have', '1K'],
    ['a lower-case mebi', '1mi'],
    ['no number', 'Mi'],
    ['an empty string', ''],
    ['more than a whole number can hold', '9000Ei'],
    ['undefined', undefined],
    ['null', null],
    ['an object', { memory: '1Gi' }],
  ])('reads %s as no limit', (_label, raw) => {
    expect(parseMemoryQuantity(raw)).toBeNull();
  });
});

describe('podMemoryLimit', () => {
  it('takes the limit of the container that names the port, not of a sidecar', () => {
    const p = pod('v-0', '10.0.0.5', { containers: [container('exporter', '64Mi', 9121), container('valkey', '768Mi', 6379)] });
    expect(podMemoryLimit(p, 6379)).toBe(768 * MI);
  });

  it('takes the only container when it names no port', () => {
    expect(podMemoryLimit(pod('v-0', '10.0.0.5', { containers: [container('valkey', '768Mi')] }), 6379)).toBe(768 * MI);
  });

  it('reports nothing when several containers have a limit and none names the port', () => {
    const p = pod('v-0', '10.0.0.5', { containers: [container('valkey', '768Mi'), container('exporter', '64Mi')] });
    expect(podMemoryLimit(p, 6379)).toBeNull();
  });

  it('reports nothing for the sidecar limit when the server sets none and names no port', () => {
    const p = pod('v-0', '10.0.0.5', { containers: [container('valkey'), container('exporter', '64Mi')] });
    expect(podMemoryLimit(p, 6379)).toBeNull();
  });

  it('reports nothing when two containers name the port', () => {
    const p = pod('v-0', '10.0.0.5', { containers: [container('a', '1Gi', 6379), container('b', '2Gi', 6379)] });
    expect(podMemoryLimit(p, 6379)).toBeNull();
  });

  it('reports nothing when the server container sets no limit', () => {
    const p = pod('v-0', '10.0.0.5', { containers: [container('valkey', undefined, 6379), container('exporter', '64Mi', 9121)] });
    expect(podMemoryLimit(p, 6379)).toBeNull();
    expect(podMemoryLimit(pod('v-1', '10.0.0.6', { containers: [{ name: 'valkey', resources: { limits: { cpu: '1' } } }] }), 6379)).toBeNull();
  });

  it('counts a pod-level limit, alone or when it is the lower one', () => {
    const alone = pod('v-0', '10.0.0.5', { containers: [container('valkey'), container('exporter')], resources: { limits: { memory: '1Gi' } } });
    expect(podMemoryLimit(alone, 6379)).toBe(2 ** 30);
    const lower = pod('v-0', '10.0.0.5', { containers: [container('valkey', '2Gi', 6379)], resources: { limits: { memory: '1Gi' } } });
    expect(podMemoryLimit(lower, 6379)).toBe(2 ** 30);
    const higher = pod('v-0', '10.0.0.5', { containers: [container('valkey', '768Mi', 6379)], resources: { limits: { memory: '1Gi' } } });
    expect(podMemoryLimit(higher, 6379)).toBe(768 * MI);
  });

  it('reports nothing for a quantity it cannot read or a pod without a spec', () => {
    expect(podMemoryLimit(pod('v-0', '10.0.0.5', { containers: [container('valkey', '1Kb', 6379)] }), 6379)).toBeNull();
    expect(podMemoryLimit({ metadata: { name: 'v-0' } }, 6379)).toBeNull();
  });

  describe('after a resize in place', () => {
    const resized = (applied: Pod['status'], spec = '2Gi'): Pod => ({
      ...pod('v-0', '10.0.0.5', { containers: [container('exporter', '64Mi', 9121), container('valkey', spec, 6379)] }),
      status: { phase: 'Running', podIP: '10.0.0.5', ...applied },
    });

    it('takes the limit the kubelet applied to the container, not the one in the spec', () => {
      const applied = { containerStatuses: [{ name: 'exporter', resources: { limits: { memory: '64Mi' } } }, { name: 'valkey', resources: { limits: { memory: '1Gi' } } }] };
      expect(podMemoryLimit(resized(applied), 6379)).toBe(2 ** 30);
    });

    it('takes the spec when the status names no limit for the container', () => {
      expect(podMemoryLimit(resized({ containerStatuses: [{ name: 'valkey' }] }), 6379)).toBe(2 ** 31);
      expect(podMemoryLimit(resized({ containerStatuses: [{ name: 'valkey', resources: { limits: { cpu: '1' } } }] }), 6379)).toBe(2 ** 31);
      expect(podMemoryLimit(resized({ containerStatuses: [{ name: 'exporter', resources: { limits: { memory: '64Mi' } } }] }), 6379)).toBe(2 ** 31);
    });

    it('still counts a lower pod-level limit', () => {
      const p = resized({ containerStatuses: [{ name: 'valkey', resources: { limits: { memory: '4Gi' } } }] });
      p.spec = { ...p.spec, resources: { limits: { memory: '3Gi' } } };
      expect(podMemoryLimit(p, 6379)).toBe(3 * 2 ** 30);
    });
  });
});

describe('podOf', () => {
  const pods = [
    pod('v-0', '10.0.0.5', { containers: [container('valkey', '768Mi', 6379)] }),
    pod('v-1', '10.0.0.6', { containers: [container('valkey', '1Gi', 6379)] }),
  ];

  it('finds the pod with the node\'s IP', () => {
    expect(podOf(pods, node({ host: '10.0.0.6' }))?.metadata.name).toBe('v-1');
  });

  it('finds an IPv6 or second-family address among podIPs', () => {
    const dual: Pod = { metadata: { name: 'v-2' }, status: { podIP: '10.0.0.7', podIPs: [{ ip: '10.0.0.7' }, { ip: 'fd00::7' }] } };
    expect(podOf([...pods, dual], node({ host: 'fd00::7' }))?.metadata.name).toBe('v-2');
  });

  it('finds a node dialled by name by the first label of its hostname', () => {
    expect(podOf(pods, node({ host: 'v-1.valkey.db.svc.cluster.local' }))?.metadata.name).toBe('v-1');
    expect(podOf(pods, node({ host: 'unrelated', hostname: 'v-0.valkey.db.svc' }))?.metadata.name).toBe('v-0');
  });

  it('prefers the IP over a name that points elsewhere', () => {
    expect(podOf(pods, node({ host: '10.0.0.5', hostname: 'v-1.valkey.db.svc' }))?.metadata.name).toBe('v-0');
  });

  it('finds none for a Service name or an address no pod has', () => {
    expect(podOf(pods, node({ host: 'valkey.db.svc' }))).toBeNull();
    expect(podOf(pods, node({ host: '10.0.0.99' }))).toBeNull();
  });

  it('finds none when two pods share the address (host network)', () => {
    const shared = [pod('a', '192.168.1.10', {}), pod('b', '192.168.1.10', {})];
    expect(podOf(shared, node({ host: '192.168.1.10' }))).toBeNull();
  });

  it('passes over a finished pod whose IP another pod took', () => {
    const reused = [pod('job-x', '10.0.0.5', {}, 'Succeeded'), pod('old', '10.0.0.5', {}, 'Failed'), pods[0]];
    expect(podOf(reused, node())?.metadata.name).toBe('v-0');
  });
});

describe('nodeMemoryLimits', () => {
  it('maps each node whose pod has a limit', () => {
    const pods = [
      pod('v-0', '10.0.0.5', { containers: [container('valkey', '768Mi', 6379)] }),
      pod('v-1', '10.0.0.6', { containers: [container('valkey', undefined, 6379)] }),
    ];
    const { limits, unreadable } = nodeMemoryLimits(pods, [
      node({ id: 'aaa', host: '10.0.0.5' }),
      node({ id: 'bbb', host: '10.0.0.6' }),
      node({ id: 'ccc', host: '10.0.0.7' }),
    ]);

    expect(Array.from(limits)).toEqual([['aaa', 768 * MI]]);
    expect(unreadable).toEqual([]);
  });

  it('names the pods of the nodes whose limit it cannot read, and no other pod', () => {
    const pods = [
      pod('v-1', '10.0.0.6', { containers: [container('valkey', '1Kb', 6379)] }),
      pod('v-0', '10.0.0.5', { containers: [container('valkey', '2Gi', 6379)], resources: { limits: { memory: 'lots' } } }),
      pod('other', '10.0.0.9', { containers: [container('app', 'much', 8080)] }),
    ];
    const { limits, unreadable } = nodeMemoryLimits(pods, [node({ id: 'aaa', host: '10.0.0.5' }), node({ id: 'bbb', host: '10.0.0.6' })]);

    expect(Array.from(limits)).toEqual([['aaa', 2 ** 31]]);
    expect(unreadable).toEqual(['v-0 ("lots")', 'v-1 ("1Kb")']);
  });
});

describe('PodReader', () => {
  const PATH = '/api/v1/namespaces/db/pods?limit=500';
  const valkey = (name: string, ip: string, memory?: string) => pod(name, ip, { containers: [container('valkey', memory, 6379)] });
  const reader = (get: jest.Mock, enabled = true) => new PodReader({ get } as never, { enabled, reuseMs: 54_000 });

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('lists the namespace page by page and leaves finished pods out', async () => {
    const pages: Record<string, { metadata: { continue?: string }; items: Pod[] }> = {
      [PATH]: { metadata: { continue: 'next page' }, items: [valkey('v-0', '10.0.0.5', '768Mi'), pod('job-x', '10.0.0.5', {}, 'Succeeded')] },
      [`${PATH}&continue=next%20page`]: { metadata: {}, items: [valkey('v-1', '10.0.0.6'), pod('old', '10.0.0.6', {}, 'Failed')] },
    };
    const get = jest.fn(async (path: string) => pages[path]);

    const pods = await reader(get).read('db');

    expect(get.mock.calls.map(([path]) => path)).toEqual(Object.keys(pages));
    expect(pods.map((p) => p.metadata.name)).toEqual(['v-0', 'v-1']);
  });

  it('keeps of each pod only what finding it and reading its limit take', async () => {
    const full = {
      metadata: { name: 'v-0', namespace: 'db', uid: 'u-1', labels: { app: 'valkey' }, annotations: { note: 'x'.repeat(1000) }, managedFields: [{ manager: 'kubelet' }] },
      spec: {
        nodeName: 'worker-1',
        volumes: [{ name: 'data' }],
        resources: { limits: { memory: '1Gi', cpu: '2' }, requests: { memory: '1Gi' } },
        containers: [
          {
            name: 'valkey',
            image: 'valkey/valkey:9',
            env: [{ name: 'PASSWORD', value: 'secret' }],
            ports: [{ name: 'client', containerPort: 6379, protocol: 'TCP' }],
            resources: { limits: { memory: '768Mi', cpu: '1' }, requests: { memory: '512Mi' } },
          },
        ],
      },
      status: {
        phase: 'Running',
        hostIP: '192.168.1.10',
        podIP: '10.0.0.5',
        podIPs: [{ ip: '10.0.0.5' }],
        conditions: [{ type: 'Ready', status: 'True' }],
        containerStatuses: [{ name: 'valkey', ready: true, image: 'valkey/valkey:9', resources: { limits: { memory: '512Mi', cpu: '1' } } }],
      },
    };
    const get = jest.fn().mockResolvedValue({ metadata: {}, items: [full] });

    const [kept] = await reader(get).read('db');

    expect(kept).toEqual({
      metadata: { name: 'v-0' },
      spec: {
        resources: { limits: { memory: '1Gi' } },
        containers: [{ name: 'valkey', ports: [{ containerPort: 6379 }], resources: { limits: { memory: '768Mi' } } }],
      },
      status: {
        phase: 'Running',
        podIP: '10.0.0.5',
        podIPs: [{ ip: '10.0.0.5' }],
        containerStatuses: [{ name: 'valkey', resources: { limits: { memory: '512Mi' } } }],
      },
    });
    expect(podMemoryLimit(kept, 6379)).toBe(512 * MI);
    expect(podOf([kept], node())).toBe(kept);
  });

  it('reads a namespace once for callers that ask together, and each namespace for itself', async () => {
    const get = jest.fn(async (path: string) => ({ metadata: {}, items: [valkey(path.includes('/db/') ? 'v-0' : 'w-0', '10.0.0.5', '768Mi')] }));
    const pods = reader(get);

    const [first, second, other] = await Promise.all([pods.read('db'), pods.read('db'), pods.read('staging')]);

    expect(get).toHaveBeenCalledTimes(2);
    expect(second).toBe(first);
    expect(other.map((p) => p.metadata.name)).toEqual(['w-0']);
  });

  it('reuses a read until it is older than asked for', async () => {
    const get = jest.fn().mockResolvedValue({ metadata: {}, items: [] });
    const pods = reader(get);
    await pods.read('db');

    await jest.advanceTimersByTimeAsync(53_999);
    await pods.read('db');
    expect(get).toHaveBeenCalledTimes(1);

    // A caller that needs a younger read than the one at hand gets a new one.
    await pods.read('db', 5_000);
    expect(get).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(4_999);
    await pods.read('db', 5_000);
    expect(get).toHaveBeenCalledTimes(2);

    await jest.advanceTimersByTimeAsync(54_000);
    await pods.read('db');
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('lets a refused read stand for a quarter of an hour, whatever age is asked for', async () => {
    const get = jest.fn().mockRejectedValue(new KubeApiError(403, PATH, 'forbidden'));
    const pods = reader(get);
    await expect(pods.read('db')).rejects.toThrow(/403/);

    await jest.advanceTimersByTimeAsync(POD_READ_FORBIDDEN_RETRY_MS - 1);
    await expect(pods.read('db', 5_000)).rejects.toThrow(/403/);
    expect(get).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1);
    get.mockResolvedValue({ metadata: {}, items: [valkey('v-0', '10.0.0.5', '768Mi')] });
    expect(await pods.read('db')).toHaveLength(1);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('lets any other failure stand for a few seconds only', async () => {
    const get = jest.fn().mockRejectedValue(new KubeApiError(500, PATH, 'etcd unavailable'));
    const pods = reader(get);
    await expect(pods.read('db')).rejects.toThrow(/500/);
    await expect(pods.read('db')).rejects.toThrow(/500/);
    expect(get).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(POD_READ_FAILED_RETRY_MS);
    await expect(pods.read('db')).rejects.toThrow(/500/);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('gives up on a read that takes too long, and ends the request', async () => {
    let signal: AbortSignal | undefined;
    const get = jest.fn((_path: string, given: AbortSignal) => {
      signal = given;
      return new Promise(() => undefined);
    });
    const failed = reader(get).read('db').catch((err: Error) => err.message);

    await jest.advanceTimersByTimeAsync(POD_READ_TIMEOUT_MS - 1);
    expect(signal?.aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(1);

    expect(await failed).toBe('the pods of db were not read within 3s');
    expect(signal?.aborted).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('leaves no timer behind after a read that answered', async () => {
    const get = jest.fn().mockResolvedValue({ metadata: {}, items: [] });
    await reader(get).read('db');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('never asks the API when it is told not to read pods', async () => {
    const get = jest.fn();
    expect(await reader(get, false).read('db')).toEqual([]);
    expect(get).not.toHaveBeenCalled();
  });

  it('forgets a namespace nobody asks about any more', async () => {
    const get = jest.fn().mockResolvedValue({ metadata: {}, items: [] });
    const pods = reader(get);
    await pods.read('gone');
    await jest.advanceTimersByTimeAsync(54_000);
    await pods.read('db');

    expect(Array.from((pods as unknown as { reads: Map<string, unknown> }).reads.keys())).toEqual(['db']);
  });
});
