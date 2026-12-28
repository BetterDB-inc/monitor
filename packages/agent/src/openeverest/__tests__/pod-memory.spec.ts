import { parseMemoryQuantity, podMemoryLimit, podOf, readPodMemoryLimits, Pod } from '../pod-memory';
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

describe('readPodMemoryLimits', () => {
  it('lists the namespace once, page by page, and maps each node that has a limit', async () => {
    const pages: Record<string, { metadata: { continue?: string }; items: Pod[] }> = {
      '/api/v1/namespaces/db/pods?limit=500': {
        metadata: { continue: 'next page' },
        items: [pod('v-0', '10.0.0.5', { containers: [container('valkey', '768Mi', 6379)] })],
      },
      '/api/v1/namespaces/db/pods?limit=500&continue=next%20page': {
        metadata: {},
        items: [pod('v-1', '10.0.0.6', { containers: [container('valkey', undefined, 6379)] })],
      },
    };
    const get = jest.fn(async (path: string) => pages[path]);

    const limits = await readPodMemoryLimits({ get } as never, 'db', [
      node({ id: 'aaa', host: '10.0.0.5' }),
      node({ id: 'bbb', host: '10.0.0.6' }),
      node({ id: 'ccc', host: '10.0.0.7' }),
    ]);

    expect(get.mock.calls.map(([path]) => path)).toEqual(Object.keys(pages));
    expect(Array.from(limits)).toEqual([['aaa', 768 * MI]]);
  });

  it('throws what the Kubernetes API answered, for the caller to judge', async () => {
    const get = jest.fn().mockRejectedValue(new Error('Kubernetes API 403 on /api/v1/namespaces/db/pods'));
    await expect(readPodMemoryLimits({ get } as never, 'db', [node()])).rejects.toThrow(/403/);
  });
});
