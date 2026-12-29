import {
  KubeApiError,
  KubeNotInClusterError,
  KubeUnreachableError,
  inClusterNamespace,
} from '../operators/kube-client';
import {
  POD_LIMIT_MAX_CAUSES,
  POD_LIMIT_MAX_READS,
  POD_LIMIT_RETRY_MS,
  POD_LIMIT_SAY_AGAIN_MS,
  POD_LIMIT_TTL_MS,
  PodMemoryLimitService,
  podMemoryLimitSource,
  limitAmong,
  parseMemoryQuantity,
  podLimitFor,
  podLimitScope,
  serviceOf,
} from '../operators/pod-memory-limit';

const MI = 2 ** 20;
const IP = '10.244.1.7';

interface PodOptions {
  name?: string;
  namespace?: string;
  ip?: string;
  phase?: string;
  hostNetwork?: boolean;
  podLimit?: string;
  deleting?: boolean;
  applied?: Record<string, string>;
  containers?: { name: string; port?: number; limit?: string }[];
}

function pod(options: PodOptions = {}) {
  const containers = options.containers ?? [{ name: 'valkey', port: 6379, limit: '768Mi' }];
  return {
    metadata: {
      name: options.name ?? 'valkey-0',
      namespace: options.namespace ?? 'db',
      ...(options.deleting ? { deletionTimestamp: '2026-12-27T20:00:00Z' } : {}),
    },
    spec: {
      ...(options.hostNetwork ? { hostNetwork: true } : {}),
      ...(options.podLimit ? { resources: { limits: { memory: options.podLimit } } } : {}),
      containers: containers.map((each) => ({
        name: each.name,
        ...(each.port ? { ports: [{ containerPort: each.port }] } : {}),
        ...(each.limit ? { resources: { limits: { memory: each.limit } } } : {}),
      })),
    },
    status: {
      phase: options.phase ?? 'Running',
      podIP: options.ip ?? IP,
      podIPs: [{ ip: options.ip ?? IP }],
      ...(options.applied
        ? {
            containerStatuses: Object.entries(options.applied).map(([name, memory]) => ({
              name,
              resources: { limits: { memory } },
            })),
          }
        : {}),
    },
  };
}

describe('parseMemoryQuantity', () => {
  it.each([
    ['768Mi', 768 * MI],
    ['1Gi', 2 ** 30],
    ['512Ki', 512 * 1024],
    ['2Ti', 2 * 2 ** 40],
    ['129M', 129_000_000],
    ['1G', 1_000_000_000],
    ['64k', 64_000],
    ['805306368', 805_306_368],
    ['129e6', 129_000_000],
    ['1.5Gi', 1.5 * 2 ** 30],
    ['1E9', 1_000_000_000],
    ['.5Gi', 2 ** 29],
    [' 768Mi ', 768 * MI],
    ['9007199254740991', Number.MAX_SAFE_INTEGER],
  ])('reads %s', (raw, bytes) => {
    expect(parseMemoryQuantity(raw)).toBe(bytes);
  });

  // The first two are what the API answers for a limit of 1.2Gi and of 1.2345678Gi.
  it.each([
    ['1288490188800m', 1_288_490_189],
    ['1325607081423667200n', 1_325_607_082],
    ['1073741824000m', 2 ** 30],
    ['1073741824000001u', 2 ** 30 + 1],
    ['1073741824000000001n', 2 ** 30 + 1],
    ['500m', 1],
    ['1000m', 1],
    ['1001m', 2],
    ['100u', 1],
    ['1n', 1],
    ['1.5e-3', 1],
  ])('rounds the sub-unit amount %s up to whole bytes', (raw, bytes) => {
    expect(parseMemoryQuantity(raw)).toBe(bytes);
  });

  it('rounds a fraction of a byte up, as the kubelet does', () => {
    expect(parseMemoryQuantity('1.5')).toBe(2);
    expect(parseMemoryQuantity('0.1k')).toBe(100);
  });

  it('takes a plain number', () => {
    expect(parseMemoryQuantity(805_306_368)).toBe(805_306_368);
  });

  it.each([
    '',
    '0',
    '0Mi',
    '0m',
    'm',
    '1mm',
    '1mi',
    '1U',
    '1N',
    '-1Gi',
    'Mi',
    '1 Gi',
    '1KB',
    '1gi',
    '1e',
  ])('has no bytes for %p', (raw) => {
    expect(parseMemoryQuantity(raw)).toBeNull();
  });

  it('has no bytes for what is not a quantity or cannot be held exactly', () => {
    expect(parseMemoryQuantity(undefined)).toBeNull();
    expect(parseMemoryQuantity(null)).toBeNull();
    expect(parseMemoryQuantity(1.5)).toBeNull();
    expect(parseMemoryQuantity(0)).toBeNull();
    expect(parseMemoryQuantity('9000Ei')).toBeNull();
    expect(parseMemoryQuantity('9007199254740993')).toBeNull();
    expect(parseMemoryQuantity('1e400')).toBeNull();
  });
});

describe('podLimitScope', () => {
  const own = () => 'betterdb';

  it('looks in its own namespace by default', () => {
    expect(podLimitScope({}, own)).toEqual({ kind: 'namespaces', namespaces: ['betterdb'] });
  });

  it('looks in the namespaces listed, each once', () => {
    expect(podLimitScope({ POD_MEMORY_LIMIT_NAMESPACES: ' db, cache ,db,' }, own)).toEqual({
      kind: 'namespaces',
      namespaces: ['db', 'cache'],
    });
  });

  it('looks in every namespace for *', () => {
    expect(podLimitScope({ POD_MEMORY_LIMIT_NAMESPACES: '*' }, own)).toEqual({ kind: 'cluster' });
  });

  it.each(['false', '0', 'no', 'OFF'])('is off for POD_MEMORY_LIMIT_LOOKUP=%s', (value) => {
    expect(podLimitScope({ POD_MEMORY_LIMIT_LOOKUP: value }, own)).toEqual({ kind: 'off' });
  });

  it('is off outside a pod with no namespace named', () => {
    expect(podLimitScope({}, () => null)).toEqual({ kind: 'off' });
  });
});

describe('inClusterNamespace', () => {
  it('reads the namespace of the mounted ServiceAccount', () => {
    const read = jest.fn(() => Buffer.from('betterdb\n'));
    expect(inClusterNamespace(read)).toBe('betterdb');
    expect(read).toHaveBeenCalledWith('/var/run/secrets/kubernetes.io/serviceaccount/namespace');
  });

  it('is null when none is mounted', () => {
    expect(
      inClusterNamespace(() => {
        throw new Error('ENOENT');
      }),
    ).toBeNull();
  });
});

describe('serviceOf', () => {
  it.each([
    ['valkey', { name: 'valkey', namespace: 'betterdb' }],
    ['valkey.db', { name: 'valkey', namespace: 'db' }],
    ['valkey.db.svc', { name: 'valkey', namespace: 'db' }],
    ['valkey.db.svc.cluster.local', { name: 'valkey', namespace: 'db' }],
    ['Valkey.db.svc.k8s.example.', { name: 'valkey', namespace: 'db' }],
    ['valkey-0.valkey-headless.db.svc.cluster.local', null],
    ['my-cache.abc123.use1.cache.amazonaws.com', null],
  ])('reads %s', (host, service) => {
    expect(serviceOf(host, 'betterdb')).toEqual(service);
  });

  it('needs a namespace', () => {
    expect(serviceOf('valkey', null)).toBeNull();
  });
});

describe('podLimitFor', () => {
  it('takes the only container', () => {
    expect(podLimitFor(pod({ containers: [{ name: 'valkey', limit: '768Mi' }] }), 6379)).toEqual({
      limit: { bytes: 768 * MI, container: 'valkey' },
      matched: false,
    });
  });

  it('takes the container that exposes the port, next to a sidecar with a limit', () => {
    const judged = podLimitFor(
      pod({
        containers: [
          { name: 'exporter', port: 9121, limit: '64Mi' },
          { name: 'valkey', port: 6379, limit: '768Mi' },
        ],
      }),
      6379,
    );
    expect(judged).toEqual({ limit: { bytes: 768 * MI, container: 'valkey' }, matched: true });
  });

  it('has none when two containers have a limit and neither declares the port', () => {
    const judged = podLimitFor(
      pod({
        containers: [
          { name: 'exporter', limit: '64Mi' },
          { name: 'valkey', limit: '768Mi' },
        ],
      }),
      6379,
    );
    expect(judged).toEqual({ limit: null, matched: false });
  });

  it('has none when two containers declare the port', () => {
    const judged = podLimitFor(
      pod({
        containers: [
          { name: 'a', port: 6379, limit: '64Mi' },
          { name: 'b', port: 6379, limit: '768Mi' },
        ],
      }),
      6379,
    );
    expect(judged).toEqual({ limit: null, matched: true });
  });

  it('has none when the container that exposes the port has no limit', () => {
    const judged = podLimitFor(
      pod({
        containers: [
          { name: 'exporter', port: 9121, limit: '64Mi' },
          { name: 'valkey', port: 6379 },
        ],
      }),
      6379,
    );
    expect(judged).toEqual({ limit: null, matched: true });
  });

  it('takes the limit of the pod when no container has one', () => {
    const judged = podLimitFor(
      pod({ podLimit: '1Gi', containers: [{ name: 'valkey', port: 6379 }, { name: 'exporter' }] }),
      6379,
    );
    expect(judged).toEqual({ limit: { bytes: 2 ** 30, container: null }, matched: true });
    expect(
      podLimitFor(pod({ podLimit: '1Gi', containers: [{ name: 'a' }, { name: 'b' }] }), 6379),
    ).toEqual({ limit: { bytes: 2 ** 30, container: null }, matched: false });
  });

  it('takes the limit of the pod when several containers have one and none declares the port', () => {
    const judged = podLimitFor(
      pod({
        podLimit: '1Gi',
        containers: [
          { name: 'exporter', limit: '64Mi' },
          { name: 'valkey', limit: '768Mi' },
        ],
      }),
      6379,
    );
    expect(judged).toEqual({ limit: { bytes: 2 ** 30, container: null }, matched: false });
  });

  it('takes the lower of the container limit and the limit of the pod', () => {
    expect(podLimitFor(pod({ podLimit: '512Mi' }), 6379).limit).toEqual({
      bytes: 512 * MI,
      container: null,
    });
    expect(podLimitFor(pod({ podLimit: '2Gi' }), 6379).limit).toEqual({
      bytes: 768 * MI,
      container: 'valkey',
    });
  });

  it('takes the limit the kubelet applied over the one in the spec', () => {
    expect(podLimitFor(pod({ applied: { valkey: '1Gi' } }), 6379).limit).toEqual({
      bytes: 2 ** 30,
      container: 'valkey',
    });
  });

  it('has none for a pod without any memory limit', () => {
    expect(podLimitFor(pod({ containers: [{ name: 'valkey', port: 6379 }] }), 6379)).toEqual({
      limit: null,
      matched: true,
    });
  });

  it('does not take a pod on the host network that does not declare the port', () => {
    const judged = podLimitFor(
      pod({ hostNetwork: true, containers: [{ name: 'node-exporter', limit: '64Mi' }] }),
      6379,
    );
    expect(judged).toEqual({ limit: null, matched: false });
  });

  it('has none when the limit is not a memory quantity', () => {
    expect(
      podLimitFor(pod({ containers: [{ name: 'valkey', port: 6379, limit: '1KB' }] }), 6379).limit,
    ).toBeNull();
  });
});

describe('limitAmong', () => {
  it('names the pod and the container', () => {
    expect(limitAmong([pod()], 6379)).toEqual({
      bytes: 768 * MI,
      namespace: 'db',
      pod: 'valkey-0',
      container: 'valkey',
    });
  });

  it('has none without a pod', () => {
    expect(limitAmong([], 6379)).toBeNull();
  });

  it('leaves out a pod that is not running or is being deleted', () => {
    expect(limitAmong([pod({ phase: 'Succeeded' })], 6379)).toBeNull();
    expect(limitAmong([pod({ deleting: true })], 6379)).toBeNull();
    expect(limitAmong([pod({ phase: 'Failed', name: 'old' }), pod()], 6379)?.pod).toBe('valkey-0');
  });

  it('takes the pod that exposes the port over others at the same address', () => {
    const others = pod({
      name: 'node-exporter',
      hostNetwork: true,
      containers: [{ name: 'exporter', port: 9100, limit: '64Mi' }],
    });
    const valkey = pod({ hostNetwork: true });
    expect(limitAmong([others, valkey], 6379)?.pod).toBe('valkey-0');
  });

  it('takes one limit for the replicas behind a name when they all have it', () => {
    expect(limitAmong([pod(), pod({ name: 'valkey-1' })], 6379)?.bytes).toBe(768 * MI);
  });

  it('has none when the pods behind a name differ', () => {
    const bigger = pod({
      name: 'valkey-1',
      containers: [{ name: 'valkey', port: 6379, limit: '1Gi' }],
    });
    const unlimited = pod({ name: 'valkey-2', containers: [{ name: 'valkey', port: 6379 }] });
    expect(limitAmong([pod(), bigger], 6379)).toBeNull();
    expect(limitAmong([pod(), unlimited], 6379)).toBeNull();
  });
});

describe('PodMemoryLimitService', () => {
  type Answer = { items: unknown[] } | Error;

  function setup(
    options: {
      env?: NodeJS.ProcessEnv;
      own?: string | null;
      answer?: (path: string) => Answer;
      resolve?: (host: string) => Promise<string[]>;
      // 0.5 is the middle of the spread: the entry lasts exactly its time.
      random?: () => number;
    } = {},
  ) {
    let clock = 1_800_000_000_000;
    const paths: string[] = [];
    const logs: string[] = [];
    const state = { answer: options.answer ?? ((): Answer => ({ items: [pod()] })) };
    const kube = {
      get: jest.fn(async (path: string) => {
        paths.push(path);
        const answer = state.answer(path);
        if (answer instanceof Error) throw answer;
        return answer as never;
      }),
    };
    const service = new PodMemoryLimitService({
      kube,
      env: options.env ?? {},
      ownNamespace: () => (options.own === undefined ? 'db' : options.own),
      resolve: options.resolve ?? (async () => [IP]),
      now: () => clock,
      random: options.random ?? (() => 0.5),
      log: (message) => logs.push(message),
    });
    return {
      service,
      kube,
      paths,
      logs,
      state,
      advance: (ms: number) => {
        clock += ms;
      },
    };
  }

  const LIMIT = { bytes: 768 * MI, namespace: 'db', pod: 'valkey-0', container: 'valkey' };
  // resourceVersion=0: the API server answers from its cache, without a quorum read.
  const selector = (ip: string) =>
    `fieldSelector=${encodeURIComponent(`status.podIP=${ip}`)}&resourceVersion=0`;

  it('finds the pod of a node by its IP, in its own namespace', async () => {
    const { service, paths } = setup();
    expect(await service.limitOf(IP, 6379)).toEqual(LIMIT);
    expect(paths).toEqual([`/api/v1/namespaces/db/pods?${selector(IP)}`]);
  });

  it('resolves a name first', async () => {
    const resolve = jest.fn(async () => [IP]);
    const { service, paths } = setup({ resolve });
    expect(await service.limitOf('valkey-0.valkey.db.svc', 6379)).toEqual(LIMIT);
    expect(resolve).toHaveBeenCalledWith('valkey-0.valkey.db.svc');
    expect(paths).toEqual([`/api/v1/namespaces/db/pods?${selector(IP)}`]);
  });

  it('asks for each address of a name that has several', async () => {
    const second = '10.244.2.9';
    const { service, paths } = setup({
      resolve: async () => [IP, second],
      answer: (path) => ({
        items: [
          path.includes(encodeURIComponent(second)) ? pod({ name: 'valkey-1', ip: second }) : pod(),
        ],
      }),
    });
    expect((await service.limitOf('valkey-headless', 6379))?.bytes).toBe(768 * MI);
    expect(paths).toHaveLength(2);
  });

  it('looks in each namespace listed', async () => {
    const { service, paths } = setup({
      env: { POD_MEMORY_LIMIT_NAMESPACES: 'cache,db' },
      answer: (path) => ({ items: path.includes('/namespaces/db/') ? [pod()] : [] }),
    });
    expect(await service.limitOf(IP, 6379)).toEqual(LIMIT);
    expect(paths).toEqual([
      `/api/v1/namespaces/cache/pods?${selector(IP)}`,
      `/api/v1/namespaces/db/pods?${selector(IP)}`,
    ]);
  });

  it('looks in every namespace with one call', async () => {
    const { service, paths } = setup({ env: { POD_MEMORY_LIMIT_NAMESPACES: '*' } });
    expect(await service.limitOf(IP, 6379)).toEqual(LIMIT);
    expect(paths).toEqual([`/api/v1/pods?${selector(IP)}`]);
  });

  it('leaves out a pod the API returned for another address', async () => {
    const { service } = setup({ answer: () => ({ items: [pod({ ip: '10.244.9.9' })] }) });
    expect(await service.limitOf(IP, 6379)).toBeNull();
  });

  it('has none for a node that is not a pod where it looks, or a pod without a limit', async () => {
    expect(await setup({ answer: () => ({ items: [] }) }).service.limitOf(IP, 6379)).toBeNull();
    const unlimited = pod({ containers: [{ name: 'valkey', port: 6379 }] });
    expect(
      await setup({ answer: () => ({ items: [unlimited] }) }).service.limitOf(IP, 6379),
    ).toBeNull();
  });

  describe('a node named by its Service', () => {
    const CLUSTER_IP = '10.96.12.34';
    const SECOND = '10.244.2.9';
    const NAME = 'my-valkey.db.svc.cluster.local';
    const SLICES = `/apis/discovery.k8s.io/v1/namespaces/db/endpointslices?labelSelector=${encodeURIComponent('kubernetes.io/service-name=my-valkey')}&resourceVersion=0`;

    const slice = (ips: string[], ports = [6379], ready = true) => ({
      ports: ports.map((port) => ({ port })),
      endpoints: ips.map((ip) => ({ addresses: [ip], conditions: { ready } })),
    });

    // Answers for the slices of the Service, and for each pod by its IP.
    function behind(
      slices: Answer,
      pods: Record<string, ReturnType<typeof pod>>,
      env: NodeJS.ProcessEnv = {},
    ) {
      return setup({
        env,
        resolve: async () => [CLUSTER_IP],
        answer: (path) => {
          if (path.includes('/endpointslices?')) return slices;
          const ip = Object.keys(pods).find((each) => path.includes(`podIP%3D${each}&`));
          return { items: ip ? [pods[ip]] : [] };
        },
      });
    }

    it('finds the pod behind it, after no pod had the address itself', async () => {
      const { service, paths, logs } = behind({ items: [slice([IP])] }, { [IP]: pod() });
      expect(await service.limitOf(NAME, 6379)).toEqual(LIMIT);
      expect(paths).toEqual([
        `/api/v1/namespaces/db/pods?${selector(CLUSTER_IP)}`,
        SLICES,
        `/api/v1/namespaces/db/pods?${selector(IP)}`,
      ]);
      expect(logs).toEqual([]);
    });

    it('takes the port the pod listens on when the Service has another', async () => {
      const node = pod({
        containers: [
          { name: 'valkey', port: 6379, limit: '768Mi' },
          { name: 'proxy', port: 7000, limit: '64Mi' },
        ],
      });
      const { service } = behind({ items: [slice([IP])] }, { [IP]: node });
      expect(await service.limitOf(NAME, 7000)).toEqual(LIMIT);
    });

    it('goes by the port of the connection when the Service has several', async () => {
      const node = pod({
        containers: [
          { name: 'valkey', port: 6379, limit: '768Mi' },
          { name: 'metrics', port: 9121, limit: '64Mi' },
        ],
      });
      const several = { items: [slice([IP], [6379, 9121])] };
      expect(await behind(several, { [IP]: node }).service.limitOf(NAME, 6379)).toEqual(LIMIT);
      expect(await behind(several, { [IP]: node }).service.limitOf(NAME, 7000)).toBeNull();
    });

    it('takes one limit for several pods when they all have it, and none otherwise', async () => {
      const both = { items: [slice([IP, SECOND])] };
      const same = { [IP]: pod(), [SECOND]: pod({ name: 'valkey-1', ip: SECOND }) };
      expect((await behind(both, same).service.limitOf(NAME, 6379))?.bytes).toBe(768 * MI);
      const larger = [{ name: 'valkey', port: 6379, limit: '1Gi' }];
      const differ = {
        [IP]: pod(),
        [SECOND]: pod({ name: 'valkey-1', ip: SECOND, containers: larger }),
      };
      expect(await behind(both, differ).service.limitOf(NAME, 6379)).toBeNull();
    });

    it('has none when one of the endpoints is no pod', async () => {
      const both = { items: [slice([IP, SECOND])] };
      expect(await behind(both, { [IP]: pod() }).service.limitOf(NAME, 6379)).toBeNull();
    });

    it('counts a dual-stack pod once, found by its first address', async () => {
      const node = pod();
      node.status.podIPs.push({ ip: 'fd00::7' });
      const { service } = behind({ items: [slice([IP]), slice(['fd00::7'])] }, { [IP]: node });
      expect(await service.limitOf(NAME, 6379)).toEqual(LIMIT);
    });

    it('leaves out an endpoint that is not ready, without saying the name is unknown', async () => {
      const { service, logs } = behind({ items: [slice([IP], [6379], false)] }, { [IP]: pod() });
      expect(await service.limitOf(NAME, 6379)).toBeNull();
      expect(logs).toEqual([]);
    });

    it('does not look in a namespace it was not given', async () => {
      const { service, paths } = behind({ items: [slice([IP])] }, { [IP]: pod() });
      expect(await service.limitOf('my-valkey.cache.svc.cluster.local', 6379)).toBeNull();
      expect(paths).toHaveLength(1);
    });

    it('looks in the namespace of the name alone when it may read every one', async () => {
      const { service, paths } = behind(
        { items: [slice([IP])] },
        { [IP]: pod() },
        { POD_MEMORY_LIMIT_NAMESPACES: '*' },
      );
      expect(await service.limitOf(NAME, 6379)).toEqual(LIMIT);
      expect(paths[1]).toBe(SLICES);
      expect(paths[2]).toBe(`/api/v1/namespaces/db/pods?${selector(IP)}`);
    });

    it('says once that it may not list the endpoints, as with a Role from an earlier chart', async () => {
      const { service, logs, advance } = behind(
        new KubeApiError(403, SLICES, 'endpointslices is forbidden'),
        {},
      );
      expect(await service.limitOf(NAME, 6379)).toBeNull();
      advance(POD_LIMIT_TTL_MS);
      expect(await service.limitOf(NAME, 6379)).toBeNull();
      expect(logs).toEqual([
        'BetterDB may not list endpointslices in namespace db (Kubernetes API 403), so the pods behind a Service there are not found. The Helm chart grants it with podMemoryLimits.',
      ]);
    });

    it('keeps the limit it knew while the endpoints cannot be read', async () => {
      const { service, state, advance } = behind({ items: [slice([IP])] }, { [IP]: pod() });
      expect(await service.limitOf(NAME, 6379)).toEqual(LIMIT);
      const answer = state.answer;
      state.answer = (path) =>
        path.includes('/endpointslices?')
          ? new KubeUnreachableError('no answer within 10s')
          : answer(path);
      advance(POD_LIMIT_TTL_MS);
      expect(await service.limitOf(NAME, 6379)).toEqual(LIMIT);
    });
  });

  describe('caching', () => {
    it('asks the Kubernetes API once for many reads of a node', async () => {
      const { service, kube, advance } = setup();
      await Promise.all([service.limitOf(IP, 6379), service.limitOf(IP, 6379)]);
      advance(POD_LIMIT_TTL_MS - 1);
      await service.limitOf(IP, 6379);
      expect(kube.get).toHaveBeenCalledTimes(1);
    });

    it('reads again once the limit is 5 minutes old, and sees a resize', async () => {
      const { service, kube, state, advance } = setup();
      await service.limitOf(IP, 6379);
      state.answer = () => ({ items: [pod({ applied: { valkey: '1Gi' } })] });
      advance(POD_LIMIT_TTL_MS);
      expect((await service.limitOf(IP, 6379))?.bytes).toBe(2 ** 30);
      expect(kube.get).toHaveBeenCalledTimes(2);
    });

    it('remembers that a node has no pod, too', async () => {
      const { service, kube } = setup({ answer: () => ({ items: [] }) });
      await service.limitOf(IP, 6379);
      await service.limitOf(IP, 6379);
      expect(kube.get).toHaveBeenCalledTimes(1);
    });

    it('keeps the limit read before while the API does not answer, and tries again in a minute', async () => {
      const { service, kube, state, advance } = setup();
      await service.limitOf(IP, 6379);
      state.answer = () => new KubeUnreachableError('no answer within 10s');
      advance(POD_LIMIT_TTL_MS);
      expect(await service.limitOf(IP, 6379)).toEqual(LIMIT);
      advance(POD_LIMIT_RETRY_MS - 1);
      await service.limitOf(IP, 6379);
      expect(kube.get).toHaveBeenCalledTimes(2);
      advance(1);
      await service.limitOf(IP, 6379);
      expect(kube.get).toHaveBeenCalledTimes(3);
    });

    it('forgets a node', async () => {
      const { service, kube } = setup();
      await service.limitOf(IP, 6379);
      service.forget(IP, 6379);
      await service.limitOf(IP, 6379);
      expect(kube.get).toHaveBeenCalledTimes(2);
    });

    it('peeks without waiting: nothing yet, then what was read', async () => {
      const { service, kube } = setup();
      expect(service.peek(IP, 6379)).toBeUndefined();
      await service.limitOf(IP, 6379);
      expect(service.peek(IP, 6379)).toEqual(LIMIT);
      expect(kube.get).toHaveBeenCalledTimes(1);
    });

    it('peeks the old limit while it reads a new one', async () => {
      const { service, kube, advance } = setup();
      await service.limitOf(IP, 6379);
      advance(POD_LIMIT_TTL_MS);
      expect(service.peek(IP, 6379)).toEqual(LIMIT);
      await service.limitOf(IP, 6379);
      expect(kube.get).toHaveBeenCalledTimes(2);
    });

    it('reads nodes read together again up to a tenth of the 5 minutes apart', async () => {
      const other = '10.244.1.8';
      const tenth = POD_LIMIT_TTL_MS / 10;
      const draws = [0, 1];
      const { service, kube, advance } = setup({ random: () => draws.shift() ?? 0.5 });
      await service.limitOf(IP, 6379);
      await service.limitOf(other, 6379);
      advance(9 * tenth);
      await service.limitOf(IP, 6379);
      await service.limitOf(other, 6379);
      expect(kube.get).toHaveBeenCalledTimes(3);
      advance(2 * tenth - 1);
      await service.limitOf(other, 6379);
      expect(kube.get).toHaveBeenCalledTimes(3);
      advance(1);
      await service.limitOf(other, 6379);
      expect(kube.get).toHaveBeenCalledTimes(4);
    });

    it('asks for 4 nodes at a time and for the rest in turn, without holding a peek', async () => {
      const { service, kube } = setup();
      let open = 0;
      let most = 0;
      kube.get.mockImplementation(async () => {
        most = Math.max(most, ++open);
        await new Promise((done) => setImmediate(done));
        open--;
        return { items: [] } as never;
      });
      const ips = Array.from({ length: 10 }, (_, index) => `10.244.3.${index}`);
      expect(ips.map((ip) => service.peek(ip, 6379))).toEqual(ips.map(() => undefined));
      await Promise.all(ips.map((ip) => service.limitOf(ip, 6379)));
      expect(most).toBe(POD_LIMIT_MAX_READS);
      expect(kube.get).toHaveBeenCalledTimes(10);
      expect(ips.map((ip) => service.peek(ip, 6379))).toEqual(ips.map(() => null));
    });

    it('gives a turn to the next node when a read fails', async () => {
      const { service, kube } = setup({
        answer: () => new KubeUnreachableError('no answer within 10s'),
      });
      const ips = Array.from({ length: 10 }, (_, index) => `10.244.3.${index}`);
      await Promise.all(ips.map((ip) => service.limitOf(ip, 6379)));
      expect(kube.get).toHaveBeenCalledTimes(10);
    });

    it('gives a turn to the next node when an answer cannot be read', async () => {
      const { service, kube } = setup({ answer: () => ({ items: [null] }) as never });
      const ips = Array.from({ length: 10 }, (_, index) => `10.244.3.${index}`);
      ips.forEach((ip) => service.peek(ip, 6379));
      await new Promise((resolve) => setImmediate(resolve));
      expect(kube.get).toHaveBeenCalledTimes(10);
    });

    it('reads again in a minute when the pod of a limit it knew is gone, as in a restart', async () => {
      const { service, kube, state, advance } = setup();
      await service.limitOf(IP, 6379);
      state.answer = () => ({ items: [pod({ deleting: true })] });
      advance(POD_LIMIT_TTL_MS);
      expect(await service.limitOf(IP, 6379)).toBeNull();
      advance(POD_LIMIT_RETRY_MS - 1);
      await service.limitOf(IP, 6379);
      expect(kube.get).toHaveBeenCalledTimes(2);
      state.answer = () => ({ items: [pod()] });
      advance(1);
      expect(await service.limitOf(IP, 6379)).toEqual(LIMIT);
      expect(kube.get).toHaveBeenCalledTimes(3);
    });

    it('reads again in 5 minutes once the pod has been gone twice', async () => {
      const { service, kube, state, advance } = setup();
      await service.limitOf(IP, 6379);
      state.answer = () => ({ items: [] });
      advance(POD_LIMIT_TTL_MS);
      await service.limitOf(IP, 6379);
      advance(POD_LIMIT_RETRY_MS);
      await service.limitOf(IP, 6379);
      advance(POD_LIMIT_TTL_MS - 1);
      await service.limitOf(IP, 6379);
      expect(kube.get).toHaveBeenCalledTimes(3);
      advance(1);
      await service.limitOf(IP, 6379);
      expect(kube.get).toHaveBeenCalledTimes(4);
    });

    it('keeps the limit read before when the token is refused, and tries again in a minute', async () => {
      const { service, kube, logs, state, advance } = setup();
      await service.limitOf(IP, 6379);
      state.answer = (path) => new KubeApiError(401, path, 'Unauthorized');
      advance(POD_LIMIT_TTL_MS);
      expect(await service.limitOf(IP, 6379)).toEqual(LIMIT);
      advance(POD_LIMIT_RETRY_MS);
      expect(await service.limitOf(IP, 6379)).toEqual(LIMIT);
      expect(kube.get).toHaveBeenCalledTimes(3);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain('Could not list pods in namespace db');
      expect(logs[0]).toContain('Kubernetes API 401');
    });
  });

  describe('when it cannot ask', () => {
    it('is off and calls nothing for POD_MEMORY_LIMIT_LOOKUP=false', async () => {
      const { service, kube } = setup({ env: { POD_MEMORY_LIMIT_LOOKUP: 'false' } });
      expect(await service.limitOf(IP, 6379)).toBeNull();
      expect(service.peek(IP, 6379)).toBeNull();
      expect(kube.get).not.toHaveBeenCalled();
    });

    it('is off and calls nothing outside a pod', async () => {
      const { service, kube } = setup({ own: null });
      expect(await service.limitOf(IP, 6379)).toBeNull();
      expect(kube.get).not.toHaveBeenCalled();
    });

    it('stops asking once the client says BetterDB is not in a pod, and says so once', async () => {
      const { service, kube, logs } = setup({
        env: { POD_MEMORY_LIMIT_NAMESPACES: 'db' },
        answer: () => new KubeNotInClusterError('KUBERNETES_SERVICE_HOST is not set.'),
      });
      expect(await service.limitOf(IP, 6379)).toBeNull();
      expect(await service.limitOf('10.0.0.9', 6379)).toBeNull();
      expect(service.peek(IP, 6379)).toBeNull();
      expect(kube.get).toHaveBeenCalledTimes(1);
      expect(logs).toEqual(['Pod memory limits are not read: KUBERNETES_SERVICE_HOST is not set.']);
    });

    it('has none when the Role is missing, and says so once per namespace', async () => {
      const { service, logs, advance } = setup({
        env: { POD_MEMORY_LIMIT_NAMESPACES: 'cache,db' },
        answer: (path) => new KubeApiError(403, path, 'pods is forbidden'),
      });
      expect(await service.limitOf(IP, 6379)).toBeNull();
      advance(POD_LIMIT_TTL_MS);
      expect(await service.limitOf(IP, 6379)).toBeNull();
      expect(await service.limitOf('10.0.0.9', 6379)).toBeNull();
      expect(logs).toHaveLength(2);
      expect(logs[0]).toContain(
        'BetterDB may not list pods in namespace cache (Kubernetes API 403)',
      );
      expect(logs[1]).toContain('namespace db');
    });

    it('asks again for a refusal only as often as for an answer', async () => {
      const { service, kube, advance } = setup({
        answer: (path) => new KubeApiError(403, path, 'pods is forbidden'),
      });
      await service.limitOf(IP, 6379);
      advance(POD_LIMIT_TTL_MS - 1);
      await service.limitOf(IP, 6379);
      expect(kube.get).toHaveBeenCalledTimes(1);
      advance(1);
      await service.limitOf(IP, 6379);
      expect(kube.get).toHaveBeenCalledTimes(2);
    });

    it('still finds the pod in a namespace it may read when another refuses', async () => {
      const { service, logs } = setup({
        env: { POD_MEMORY_LIMIT_NAMESPACES: 'cache,db' },
        answer: (path) =>
          path.includes('/namespaces/cache/')
            ? new KubeApiError(403, path, 'pods is forbidden')
            : { items: [pod()] },
      });
      expect(await service.limitOf(IP, 6379)).toEqual(LIMIT);
      expect(logs).toHaveLength(1);
    });

    it('has none when the API does not answer, and says so once an hour', async () => {
      const { service, logs, advance } = setup({
        answer: () => new KubeUnreachableError('no answer within 10s'),
      });
      expect(await service.limitOf(IP, 6379)).toBeNull();
      advance(POD_LIMIT_SAY_AGAIN_MS - POD_LIMIT_RETRY_MS);
      expect(await service.limitOf(IP, 6379)).toBeNull();
      expect(logs).toEqual([
        'Could not list pods in namespace db, so the memory limit of pods there is not read: no answer within 10s',
      ]);
      advance(POD_LIMIT_RETRY_MS);
      await service.limitOf(IP, 6379);
      expect(logs).toHaveLength(2);
    });

    it('does not say an outage again because another read of the namespace worked', async () => {
      const down = '10.244.1.8';
      const { service, logs, advance } = setup({
        answer: (path) =>
          path.includes(encodeURIComponent(down))
            ? new KubeUnreachableError('no answer within 10s')
            : { items: [pod()] },
      });
      await service.limitOf(down, 6379);
      expect(await service.limitOf(IP, 6379)).toEqual(LIMIT);
      advance(POD_LIMIT_RETRY_MS);
      await service.limitOf(down, 6379);
      expect(logs).toHaveLength(1);
    });

    it('says a missing Role that follows an outage in the same namespace', async () => {
      const { service, logs, state, advance } = setup({
        answer: () => new KubeUnreachableError('connect ECONNREFUSED 10.96.0.1:443'),
      });
      await service.limitOf(IP, 6379);
      state.answer = (path) => new KubeApiError(403, path, 'pods is forbidden');
      advance(POD_LIMIT_RETRY_MS);
      await service.limitOf(IP, 6379);
      expect(logs).toHaveLength(2);
      expect(logs[1]).toContain('BetterDB may not list pods in namespace db (Kubernetes API 403)');
      expect(logs[1]).toContain('podMemoryLimits');
    });

    it('says a second kind of outage that follows the first in the same namespace', async () => {
      const { service, logs, state, advance } = setup({
        answer: () => new KubeUnreachableError('connect ECONNREFUSED', 'ECONNREFUSED'),
      });
      await service.limitOf(IP, 6379);
      state.answer = () => new KubeUnreachableError('certificate has expired', 'CERT_HAS_EXPIRED');
      advance(POD_LIMIT_RETRY_MS);
      await service.limitOf(IP, 6379);
      advance(POD_LIMIT_RETRY_MS);
      await service.limitOf(IP, 6379);
      expect(logs).toHaveLength(2);
      expect(logs[1]).toContain('certificate has expired');
    });

    it('holds only so many causes it has said', async () => {
      const { service, logs } = setup({
        resolve: async (host) => {
          throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
        },
      });
      const name = (index: number) => `valkey-${index}.example`;
      for (let index = 0; index <= POD_LIMIT_MAX_CAUSES; index++) {
        await service.limitOf(name(index), 6379);
      }
      expect(logs).toHaveLength(POD_LIMIT_MAX_CAUSES + 1);
      // The newest is still held and not said again; the oldest was dropped and is.
      for (const index of [POD_LIMIT_MAX_CAUSES, 0]) {
        service.forget(name(index), 6379);
        await service.limitOf(name(index), 6379);
      }
      expect(logs).toHaveLength(POD_LIMIT_MAX_CAUSES + 2);
    });

    it('has none, and does not reject, for a pod it cannot read', async () => {
      const { service, kube, logs } = setup({ answer: () => ({ items: [null] }) });
      await expect(service.limitOf(IP, 6379)).resolves.toBeNull();
      await expect(service.limitOf(IP, 6379)).resolves.toBeNull();
      expect(kube.get).toHaveBeenCalledTimes(1);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain(`Could not read the pod at ${IP}:6379`);
    });

    it('leaves no rejection behind a peek, and says the failure once', async () => {
      const { service, logs } = setup();
      jest.spyOn(service, 'limitOf').mockRejectedValue(new Error('boom'));
      expect(service.peek(IP, 6379)).toBeUndefined();
      expect(service.peek(IP, 6379)).toBeUndefined();
      await new Promise((done) => setImmediate(done));
      expect(logs).toEqual([
        `Could not read the pod at ${IP}:6379, so its memory limit is not read: boom`,
      ]);
    });

    it('has none for an answer that is not a list', async () => {
      const { service } = setup({ answer: () => ({}) as never });
      expect(await service.limitOf(IP, 6379)).toBeNull();
    });

    it('has none when the name does not resolve, and says so once', async () => {
      const { service, kube, logs, advance } = setup({
        resolve: async () => {
          throw new Error('getaddrinfo ENOTFOUND valkey.example');
        },
      });
      expect(await service.limitOf('valkey.example', 6379)).toBeNull();
      advance(POD_LIMIT_RETRY_MS);
      expect(await service.limitOf('valkey.example', 6379)).toBeNull();
      expect(kube.get).not.toHaveBeenCalled();
      expect(logs).toEqual([
        "Could not resolve valkey.example, so its pod's memory limit is not read: getaddrinfo ENOTFOUND valkey.example",
      ]);
    });

    it('says once that a name is of no pod or Service where it looks', async () => {
      const name = 'my-valkey.default.svc.cluster.local';
      const { service, logs, advance } = setup({
        resolve: async () => ['10.96.12.34'],
        answer: () => ({ items: [] }),
      });
      expect(await service.limitOf(name, 6379)).toBeNull();
      advance(24 * POD_LIMIT_SAY_AGAIN_MS);
      expect(await service.limitOf(name, 6379)).toBeNull();
      expect(logs).toEqual([
        `${name} resolves to 10.96.12.34, which is the address of no pod and of no Service with pods in namespace db. If its pod is in another namespace, list that one in POD_MEMORY_LIMIT_NAMESPACES (podMemoryLimits.namespaces in the Helm chart). Otherwise set the connection's memory limit instead. A server that is not a pod needs neither.`,
      ]);
    });

    it('names no other namespace to list when it looked in all of them', async () => {
      const { service, logs } = setup({
        env: { POD_MEMORY_LIMIT_NAMESPACES: '*' },
        resolve: async () => ['10.96.12.34'],
        answer: () => ({ items: [] }),
      });
      await service.limitOf('cache.example', 6379);
      expect(logs).toHaveLength(1);
      expect(logs[0]).not.toContain('POD_MEMORY_LIMIT_NAMESPACES');
      expect(logs[0]).toContain('no Service with pods in every namespace');
    });

    it('does not say it for an IP, a name whose pod it found, or a namespace it could not read', async () => {
      const none = setup({ answer: () => ({ items: [] }) });
      await none.service.limitOf(IP, 6379);
      expect(none.logs).toEqual([]);
      const found = setup();
      await found.service.limitOf('valkey-0.valkey.db.svc', 6379);
      expect(found.logs).toEqual([]);
      const refused = setup({ answer: (path) => new KubeApiError(403, path, 'pods is forbidden') });
      await refused.service.limitOf('valkey-0.valkey.db.svc', 6379);
      expect(refused.logs).toHaveLength(1);
      expect(refused.logs[0]).toContain('BetterDB may not list pods');
      const outage = setup({ answer: () => new KubeUnreachableError('no answer within 10s') });
      await outage.service.limitOf('valkey-0.valkey.db.svc', 6379);
      expect(outage.logs).toHaveLength(1);
      expect(outage.logs[0]).toContain('Could not list pods');
    });
  });
});

describe('podMemoryLimitSource', () => {
  const limit = { bytes: 768 * MI, namespace: 'db', pod: 'valkey-0', container: 'valkey' };
  const source = (config: object | null, ...read: unknown[]) => {
    const peek = jest.fn().mockReturnValue(read.length > 0 ? read[0] : limit);
    return { peek, source: podMemoryLimitSource({ peek }, () => config as never) };
  };

  it('gives the limit of the pod at the node address', () => {
    const { peek, source: pods } = source({ host: '10.244.1.1', port: 6379 });

    expect(pods.limitBytes('a', `${IP}:6379`)).toBe(768 * MI);
    expect(peek).toHaveBeenCalledWith(IP, 6379);
  });

  it('splits an IPv6 address at its last colon', () => {
    const { peek, source: pods } = source({ host: 'fd00::1', port: 6379 });

    pods.limitBytes('a', 'fd00::7:6379');

    expect(peek).toHaveBeenCalledWith('fd00::7', 6379);
  });

  it.each([
    ['[fd00::7]:6379', 'fd00::7'],
    ['[FD00:0:0:0:0:0:0:7]:6379', 'fd00::7'],
    ['FD00:0:0:0:0:0:0:7:6379', 'fd00::7'],
    ['[::ffff:10.244.1.7]:6379', IP],
  ])('asks for %s as the pod has it', (nodeAddr, host) => {
    const { peek, source: pods } = source({ host: 'fd00::1', port: 6379 });

    pods.limitBytes('a', nodeAddr);

    expect(peek).toHaveBeenCalledWith(host, 6379);
  });

  it.each([null, undefined])('gives none while the pod read gave %s', (read) => {
    expect(source({ host: 'valkey', port: 6379 }, read).source.limitBytes('a', `${IP}:6379`)).toBe(
      null,
    );
  });

  it.each([
    ['is not known', null],
    ['goes through an agent', { host: 'agent', port: 0 }],
    ['is pushed from outside', { host: 'valkey', port: 6379, connectionType: 'external' }],
    [
      'goes through an SSH tunnel',
      { host: 'valkey', port: 6379, sshTunnel: { enabled: true, host: 'bastion' } },
    ],
  ])('does not look when the connection %s', (_, config) => {
    const { peek, source: pods } = source(config);

    expect(pods.limitBytes('a', `${IP}:6379`)).toBeNull();
    expect(peek).not.toHaveBeenCalled();
  });

  it('looks when the SSH tunnel of the connection is switched off', () => {
    const { peek, source: pods } = source({
      host: 'valkey',
      port: 6379,
      sshTunnel: { enabled: false, host: 'bastion' },
    });

    expect(pods.limitBytes('a', `${IP}:6379`)).toBe(768 * MI);
    expect(peek).toHaveBeenCalledWith(IP, 6379);
  });

  it('does not look for a link-local address with a zone, which is no pod address', () => {
    const { peek, source: pods } = source({ host: 'fe80::1%eth0', port: 6379 });

    expect(pods.limitBytes('a', '[fe80::1%eth0]:6379')).toBeNull();
    expect(pods.limitBytes('a', 'fe80::1%eth0:6379')).toBeNull();
    expect(peek).not.toHaveBeenCalled();
  });

  it('gives none for an address without a port', () => {
    const { peek, source: pods } = source({ host: 'valkey', port: 6379 });

    expect(pods.limitBytes('a', 'valkey')).toBeNull();
    expect(pods.limitBytes('a', 'valkey:x')).toBeNull();
    expect(pods.limitBytes('a', 'valkey:')).toBeNull();
    expect(pods.limitBytes('a', 'valkey:0')).toBeNull();
    expect(peek).not.toHaveBeenCalled();
  });
});
