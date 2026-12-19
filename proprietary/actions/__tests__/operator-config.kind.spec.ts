import type {
  Action,
  ActionNodeResult,
  ConnectionManagedBy,
  OperatorConfigPayload,
} from '@betterdb/shared';
import type { NodeCommandCall } from '../../anomaly-detection/anomaly.service';
import type { SlotMoveNode } from '../../placement/placement-runner';
import type { ActionDraft } from '../action-kind';
import { OperatorConfigKind, sameConfigValue } from '../kinds/operator-config.kind';
import {
  appliesFor,
  driftEntriesOf,
  mapPod,
  reconcilerOf,
  type HyperspikeValkey,
} from '../operators/hyperspike';
import {
  KubeApiError,
  KubeNotInClusterError,
  KubeUnreachableError,
  type KubePort,
} from '../operators/kube-client';
import { setExtraConfigDirective } from '../operators/extra-config';
import { OperatorDriftService } from '../operators/operator-drift.service';
import { configSetAction } from './action-fixtures';
import undeclaredSingle from './fixtures/hyperspike/v054-undeclared-single.json';
import twoValues from './fixtures/hyperspike/v054-undeclared-two-values.json';
import resolvedA from './fixtures/hyperspike/v054-resolved-a.json';
import restored from './fixtures/hyperspike/v054-declared-restored.json';
import withLastApplied from './fixtures/hyperspike/v054-with-last-applied.json';
import aliasInConfig from './fixtures/hyperspike/v054-alias-in-extraconfig.json';
import olderOperator from './fixtures/hyperspike/v051-derived-no-drift-reporting.json';
import forbiddenBody from './fixtures/hyperspike/api-403-name-not-in-role.json';
import missingBody from './fixtures/hyperspike/api-404-missing.json';
import conflictBody from './fixtures/hyperspike/api-409-stale-rv.json';

const REF: ConnectionManagedBy = {
  kind: 'hyperspike',
  namespace: 'drift',
  name: 'vk',
  refreshSeconds: 30,
};
const PATH = '/apis/hyperspike.io/v1/namespaces/drift/valkeys/vk';

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

// The six nodes of the Phase 1 cluster, by the ids the operator reported for each pod.
function nodesOf(cr: HyperspikeValkey): SlotMoveNode[] {
  return (cr.status?.nodes ?? []).map((node, index) => ({
    id: node.id as string,
    role: index < 3 ? 'master' : 'replica',
    state: 'connected',
    slots: [],
    address: `10.0.0.${index + 1}:6379`,
  })) as unknown as SlotMoveNode[];
}

interface Fake {
  kube: KubePort & { cr: HyperspikeValkey | Error; patches: unknown[]; patchError?: Error };
  config: Map<string, Record<string, string>>;
  runIds: Map<string, string>;
  calls: string[][];
  nodes: SlotMoveNode[];
}

function fake(fixture: unknown): Fake {
  const cr = clone(fixture) as HyperspikeValkey;
  const nodes = nodesOf(cr);
  const config = new Map<string, Record<string, string>>();
  const runIds = new Map<string, string>();
  const podOf = (id: string) => cr.status?.nodes?.find((node) => node.id === id)?.name as string;
  for (const node of nodes) {
    const values: Record<string, string> = {
      'slowlog-max-len': '128',
      'slowlog-log-slower-than': '5000',
    };
    for (const drift of cr.status?.configDrift ?? []) {
      if (drift.pod === podOf(node.id)) values[drift.directive] = drift.live;
    }
    config.set(node.id, values);
    runIds.set(node.id, `run-${node.id.slice(0, 6)}`);
  }
  const kube: Fake['kube'] = {
    cr,
    patches: [],
    async get<T>(path: string): Promise<T> {
      expect(path).toBe(PATH);
      if (kube.cr instanceof Error) throw kube.cr;
      return clone(kube.cr) as T;
    },
    async mergePatch<T>(path: string, body: unknown): Promise<T> {
      expect(path).toBe(PATH);
      kube.patches.push(body);
      if (kube.patchError) throw kube.patchError;
      const current = kube.cr as HyperspikeValkey;
      const patch = body as {
        metadata: { resourceVersion: string };
        spec: { extraConfig: string };
      };
      if (patch.metadata.resourceVersion !== current.metadata.resourceVersion) {
        throw new KubeApiError(409, path, JSON.stringify(conflictBody));
      }
      current.spec = { ...current.spec, extraConfig: patch.spec.extraConfig };
      current.metadata.generation = (current.metadata.generation ?? 0) + 1;
      current.metadata.resourceVersion = String(Number(current.metadata.resourceVersion) + 1);
      return clone(current) as T;
    },
  };
  return { kube, config, runIds, calls: [], nodes };
}

function clusterOf(f: Fake) {
  return {
    readSlotMoves: jest.fn(async () => ({ report: null, nodes: f.nodes }) as never),
    callNode: jest.fn(
      async (_c: string, node: SlotMoveNode, args: readonly string[]): Promise<NodeCommandCall> => {
        f.calls.push([node.id, ...args]);
        const values = f.config.get(node.id) as Record<string, string>;
        if (args[0] === 'INFO') {
          return {
            status: 'replied',
            reply: `# Server\r\nvalkey_version:9.2.1\r\nrun_id:${f.runIds.get(node.id)}\r\n`,
          } as NodeCommandCall;
        }
        if (args[1] === 'GET')
          return { status: 'replied', reply: [args[2], values[args[2]]] } as NodeCommandCall;
        values[args[2]] = args[3];
        return { status: 'replied', reply: 'OK' } as NodeCommandCall;
      },
    ),
  };
}

function setup(fixture: unknown, ref: ConnectionManagedBy | null = REF) {
  const f = fake(fixture);
  const cluster = clusterOf(f);
  const storage = {
    listActions: jest.fn(async () => ({ items: [] as Action[], nextCursor: null })),
  };
  const drift = new OperatorDriftService({
    kube: f.kube,
    managed: { managedBy: () => ref },
    cluster,
    storage,
  });
  const support = {
    shared: () => ({
      connected: true,
      managedProvider: null,
      agent: false,
      memoryStorage: false,
      signIn: true,
      cloud: false,
    }),
    clusterEnabled: () => true,
    flag: () => true,
  };
  let clock = 0;
  const kind = new OperatorConfigKind({
    drift,
    kube: f.kube,
    cluster,
    support: support as never,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    pollMs: 1000,
    patchTimeoutMs: 10_000,
  });
  return { f, cluster, storage, drift, kind };
}

function actionOf(draft: ActionDraft, extra: Partial<Action> = {}): Action {
  return {
    ...configSetAction(),
    id: 'act:op-1',
    kind: 'operator_config',
    findingKey: draft.findingKey,
    title: draft.title,
    reason: draft.reason,
    nodeIds: draft.nodeIds,
    commands: draft.commands,
    payload: draft.payload,
    state: 'running',
    ...extra,
  } as Action;
}

const context = () => {
  const notes: ActionNodeResult[] = [];
  return { notes, now: () => 0, note: async (result: ActionNodeResult) => void notes.push(result) };
};

describe('hyperspike operator', () => {
  it('maps a pod to the node with the cluster node id status.nodes gives it', () => {
    const cr = undeclaredSingle as unknown as HyperspikeValkey;
    const nodes = nodesOf(cr);
    expect(mapPod('vk-1', cr, nodes)?.id).toBe(cr.status?.nodes?.[1].id);
    expect(mapPod('vk-9', cr, nodes)).toBeNull();
    // BetterDB does not see that node id: left unmapped, never guessed by name or order.
    expect(
      mapPod(
        'vk-1',
        cr,
        nodes.filter((_, index) => index !== 1),
      ),
    ).toBeNull();
  });

  it('shows an unmapped pod read-only', () => {
    const cr = undeclaredSingle as unknown as HyperspikeValkey;
    const [entry] = driftEntriesOf(cr, []);
    expect(entry).toMatchObject({
      pod: 'vk-1',
      nodeId: null,
      readOnly: expect.stringContaining('matched'),
    });
  });

  it.each([
    ['slowlog-max-len', 'v0.5.4', 'live'],
    ['tcp-backlog', 'v0.5.4', 'restart'],
    ['slowlog-max-len', 'v0.5.0', 'live'],
    ['slowlog-max-len', 'v0.4.0', 'restart'],
    ['slowlog-max-len', 'v0.6.0', 'may_restart'],
    ['slowlog-max-len', null, 'may_restart'],
    ['slowlog-max-len', 'main', 'may_restart'],
    ['commandlog-slow-execution-max-len', 'v0.5.4', 'restart'],
  ] as const)('%s on %s %s', (directive, version, applies) => {
    expect(appliesFor(directive, version)).toBe(applies);
  });

  it.each([
    ['maxmemory', 'BetterDB does not offer to put'],
    ['maxmemory-policy', 'BetterDB does not offer to put'],
    ['maxclients', 'BetterDB does not offer to put'],
    ['hz', 'does not offer fixes'],
    ['slowlog-max-len', null],
    ['latency-monitor-threshold', null],
  ])('gates %s', (directive, why) => {
    const cr = clone(undeclaredSingle) as unknown as HyperspikeValkey;
    cr.status!.configDrift![0].directive = directive;
    const [entry] = driftEntriesOf(cr, nodesOf(cr));
    if (why === null) expect(entry.readOnly).toBeNull();
    else expect(entry.readOnly).toContain(why);
  });

  it('leaves declared drift to the operator', () => {
    const cr = clone(undeclaredSingle) as unknown as HyperspikeValkey;
    cr.status!.configDrift![0].declared = true;
    expect(driftEntriesOf(cr, nodesOf(cr))[0].readOnly).toContain('refused');
  });

  it('names the tool that may put a patch back', () => {
    expect(reconcilerOf(withLastApplied as unknown as HyperspikeValkey)).toBe('kubectl apply');
    expect(reconcilerOf(undeclaredSingle as unknown as HyperspikeValkey)).toBeNull();
    const argo = clone(undeclaredSingle) as unknown as HyperspikeValkey;
    argo.metadata.annotations = {
      'argocd.argoproj.io/tracking-id': 'app:hyperspike.io/Valkey:drift/vk',
    };
    expect(reconcilerOf(argo)).toBe('Argo CD');
    const flux = clone(undeclaredSingle) as unknown as HyperspikeValkey;
    flux.metadata.labels = { 'kustomize.toolkit.fluxcd.io/name': 'apps' };
    expect(reconcilerOf(flux)).toBe('Flux');
  });

  it('compares values as Valkey reports them', () => {
    expect(sameConfigValue('0256', '256')).toBe(true);
    expect(sameConfigValue('yes', 'YES')).toBe(true);
    expect(sameConfigValue('256', '257')).toBe(false);
  });
});

describe('OperatorDriftService', () => {
  it.each([
    [
      '403 for a name the Role does not list',
      new KubeApiError(403, PATH, JSON.stringify(forbiddenBody)),
      'forbidden',
    ],
    [
      '404 for a missing resource',
      new KubeApiError(404, PATH, JSON.stringify(missingBody)),
      'not_found',
    ],
    [
      'an API that does not answer',
      new KubeUnreachableError('connect ECONNREFUSED'),
      'unreachable',
    ],
    ['no ServiceAccount', new KubeNotInClusterError('no pod'), 'not_in_cluster'],
    ['a 500', new KubeApiError(500, PATH, 'boom'), 'error'],
  ])('reports %s as its own state, not as no drift', async (_, error, status) => {
    const { f, drift } = setup(undeclaredSingle);
    f.kube.cr = error;
    const view = await drift.view('c1');
    expect(view.status).toBe(status);
    expect(view.entries).toEqual([]);
    expect(view.detail).not.toMatch(/no drift/i);
  });

  it('reports an operator without drift reporting as unknown, not as no drift', async () => {
    const { drift } = setup(olderOperator);
    const view = await drift.view('c1');
    expect(view.status).toBe('no_drift_reporting');
    expect(view.detail).toContain('v0.5.1');
    expect(view.detail).toContain('unknown, not absent');
  });

  it('says an empty list covers only the live directives', async () => {
    const { drift } = setup(resolvedA);
    const view = await drift.view('c1');
    expect(view).toMatchObject({ status: 'ok', entries: [] });
    expect(view.detail).toContain('only the directives it applies live');
  });

  it('reads nothing for a connection no operator runs', async () => {
    const { drift, f } = setup(undeclaredSingle, null);
    const get = jest.spyOn(f.kube, 'get');
    expect((await drift.view('c1')).status).toBe('not_managed');
    expect(get).not.toHaveBeenCalled();
  });

  it("links BetterDB's own drift proposal for the same parameter instead of repeating it", async () => {
    const { drift, storage } = setup(undeclaredSingle);
    storage.listActions.mockResolvedValue({
      items: [
        configSetAction({
          id: 'act:own',
          title: 'Set commandlog-slow-execution-max-len to 128 on 10.0.0.2:6379',
          payload: {
            source: 'drift',
            parameter: 'commandlog-slow-execution-max-len',
            target: '128',
            persist: false,
            nodes: [],
          },
        } as Partial<Action>),
      ],
      nextCursor: null,
    });
    const view = await drift.view('c1');
    expect(view.entries[0].related).toEqual([
      { actionId: 'act:own', title: expect.any(String), link: '/actions?id=act%3Aown' },
    ]);
  });

  it('links the maxclients raise config_tune made, which shows as drift once it ran', async () => {
    const cr = clone(undeclaredSingle) as HyperspikeValkey;
    cr.status!.configDrift = [
      { pod: 'vk-1', directive: 'maxclients', expected: '10000', live: '20000' },
    ];
    const { drift, storage } = setup(cr);
    const tune = [
      configSetAction({
        id: 'act:tune',
        kind: 'config_tune',
        state: 'succeeded',
        revertedBy: null,
        title: 'Raise maxclients to 20000',
        payload: { tuneId: 'maxclients', parameter: 'maxclients', target: '20000' },
      } as Partial<Action>),
    ];
    // The storage answers each listing with the states it asked for.
    storage.listActions.mockImplementation((async (_c: string, params: { states?: string[] }) => ({
      items: tune.filter((action) => params.states?.includes(action.state)),
      nextCursor: null,
    })) as never);
    const view = await drift.view('c1');
    expect(view.entries[0].related.map((each) => each.actionId)).toEqual(['act:tune']);
  });

  it('reads again at once when the managed-by setting changed, not after the cache expires', async () => {
    const { f, cluster, storage } = setup(undeclaredSingle);
    let ref: ConnectionManagedBy | null = null;
    const drift = new OperatorDriftService({
      kube: f.kube,
      managed: { managedBy: () => ref },
      cluster,
      storage,
    });
    expect((await drift.view('c1')).status).toBe('not_managed');
    ref = REF;
    expect((await drift.view('c1')).status).toBe('ok');
  });
});

describe('OperatorConfigKind', () => {
  it('proposes adding to the CR and reverting the one node, for drift it may act on', async () => {
    const { kind } = setup(undeclaredSingle);
    const drafts = await kind.discover('c1');
    expect(drafts.map((each) => (each.payload as OperatorConfigPayload).mode)).toEqual([
      'add_to_cr',
      'revert_node',
    ]);
    const add = drafts[0].payload as OperatorConfigPayload;
    expect(add).toMatchObject({
      directive: 'slowlog-max-len',
      value: '256',
      applies: 'live',
      previous: null,
    });
    expect(add.candidates[0].extraConfigAfter).toBe(
      'slowlog-log-slower-than 5000\nslowlog-max-len 256\n',
    );
    expect(add.nodes).toHaveLength(6);
    expect(drafts[0].reason).toContain('all 6 nodes, not only the drifted ones');
    const revert = drafts[1];
    expect(revert.commands).toEqual([
      {
        nodeId: expect.any(String),
        address: '10.0.0.2:6379',
        command: 'CONFIG SET slowlog-max-len 128',
      },
    ]);
  });

  it('asks for a pick when the drifted nodes hold different values', async () => {
    const { kind } = setup(twoValues);
    const [add] = await kind.discover('c1');
    const payload = add.payload as OperatorConfigPayload;
    expect(payload.value).toBeNull();
    expect(payload.candidates.map((each) => each.value)).toEqual(['256', '512']);
    const action = actionOf(add, { state: 'proposed' });
    expect(kind.approvalBlockers(action, {})).toEqual([
      { kind: 'unsupported', detail: 'Pick the value to set.' },
    ]);
    expect(kind.approvalBlockers(action, { value: '999' })[0].detail).toContain(
      'not one of the values',
    );
    expect(kind.approvalBlockers(action, { value: '512' })).toEqual([]);
    expect(kind.withApproval(action, { value: '512' }).value).toBe('512');
  });

  it('offers only per-node reverts when one drifted pod of the directive cannot be mapped', async () => {
    const { kind, f } = setup(twoValues);
    // BetterDB does not see the node vk-2 runs.
    const vk2 = (f.kube.cr as HyperspikeValkey).status!.nodes!.find((node) => node.name === 'vk-2');
    f.nodes = f.nodes.filter((node) => node.id !== vk2?.id);
    const drafts = await kind.discover('c1');
    expect(drafts.map((each) => (each.payload as OperatorConfigPayload).mode)).toEqual([
      'revert_node',
    ]);
    expect((drafts[0].payload as OperatorConfigPayload).drift[0].pod).toBe('vk-1');
  });

  it('proposes nothing for read-only drift and nothing when unmanaged', async () => {
    const cr = clone(undeclaredSingle) as unknown as HyperspikeValkey;
    cr.status!.configDrift![0].directive = 'maxmemory-policy';
    expect(await setup(cr).kind.discover('c1')).toEqual([]);
    expect(await setup(undeclaredSingle, null).kind.discover('c1')).toEqual([]);
  });

  it('keeps open proposals when the resource cannot be read', async () => {
    const { kind, f } = setup(undeclaredSingle);
    f.kube.cr = new KubeApiError(403, PATH, '');
    await expect(kind.discover('c1')).rejects.toThrow('may not read');
  });

  it('defaults to the diff when kubectl apply or GitOps manages the resource', async () => {
    const { kind } = setup(withLastApplied);
    const [add] = await kind.discover('c1');
    const action = actionOf(add, { state: 'proposed' });
    expect(kind.approvalBlockers(action, {})[0].detail).toContain('kubectl apply');
    expect(kind.approvalBlockers(action, { patchAnyway: true })).toEqual([]);
  });

  describe('a stale approval', () => {
    it('expires when extraConfig changed since the proposal', async () => {
      const { kind, f } = setup(undeclaredSingle);
      const [add] = await kind.discover('c1');
      (f.kube.cr as HyperspikeValkey).spec!.extraConfig += 'hz 20\n';
      expect(await kind.validate(actionOf(add))).toEqual([
        { kind: 'stale', detail: 'extraConfig changed since this was proposed.' },
      ]);
    });

    it('expires when the drift changed since the proposal', async () => {
      const { kind, f } = setup(undeclaredSingle);
      const [add, revert] = await kind.discover('c1');
      (f.kube.cr as HyperspikeValkey).status!.configDrift![0].live = '300';
      expect((await kind.validate(actionOf(add)))[0].kind).toBe('stale');
      expect((await kind.validate(actionOf(revert)))[0].kind).toBe('stale');
    });

    it('cancels at run time without patching when the CR changed after the gate', async () => {
      const { kind, f } = setup(undeclaredSingle);
      const [add] = await kind.discover('c1');
      (f.kube.cr as HyperspikeValkey).spec!.extraConfig = 'hz 20\n';
      const result = await kind.execute(actionOf(add), context());
      expect(result.verified).toBe(false);
      expect(result.warnings[0]).toContain('needs a new approval');
      expect(f.kube.patches).toEqual([]);
    });

    it('expires when the operator release changed what the change does', async () => {
      const { kind, f } = setup(undeclaredSingle);
      const [add] = await kind.discover('c1');
      (f.kube.cr as HyperspikeValkey).status!.workload!.operatorVersion = 'v0.9.0';
      expect((await kind.validate(actionOf(add)))[0].detail).toContain('release changed');
    });

    it('is not ready to judge when the resource cannot be read', async () => {
      const { kind, f } = setup(undeclaredSingle);
      const [add] = await kind.discover('c1');
      f.kube.cr = new KubeUnreachableError('timeout');
      expect((await kind.validate(actionOf(add)))[0].kind).toBe('unknown');
    });
  });

  it('patches only spec.extraConfig, with the resourceVersion it just read, and verifies', async () => {
    const { kind, f } = setup(undeclaredSingle);
    const [add] = await kind.discover('c1');
    const rv = (f.kube.cr as HyperspikeValkey).metadata.resourceVersion;
    // The operator: applies the value everywhere and clears the drift once patched.
    const mergePatch = f.kube.mergePatch.bind(f.kube);
    f.kube.mergePatch = async <T>(path: string, body: unknown) => {
      const out = await mergePatch<HyperspikeValkey>(path, body);
      const cr = f.kube.cr as HyperspikeValkey;
      for (const values of f.config.values()) values['slowlog-max-len'] = '256';
      cr.status!.configDrift = [];
      cr.status!.conditions = [
        ...cr.status!.conditions!.filter((each) => each.type !== 'ConfigApplied'),
        {
          type: 'ConfigApplied',
          status: 'True',
          reason: 'Applied',
          observedGeneration: cr.metadata.generation,
        },
      ];
      return out as T;
    };
    const ctx = context();
    const result = await kind.execute(actionOf(add), ctx);
    expect(f.kube.patches).toEqual([
      {
        metadata: { resourceVersion: rv },
        spec: { extraConfig: 'slowlog-log-slower-than 5000\nslowlog-max-len 256\n' },
      },
    ]);
    expect(result.verified).toBe(true);
    expect(result.nodes.every((node) => node.status === 'done' && node.after === '256')).toBe(true);
    expect(result.nodes.find((node) => node.address === '10.0.0.1:6379')?.before).toBe('128');
    expect(result.operatorPatch).toEqual({
      resourceVersionBefore: rv,
      resourceVersionAfter: String(Number(rv) + 1),
      generation: 3,
      diff: expect.stringContaining('+slowlog-max-len 256'),
    });
    expect(f.calls.some((call) => call.includes('REWRITE'))).toBe(false);
  });

  it('stops at a 409 without retrying', async () => {
    const { kind, f } = setup(undeclaredSingle);
    const [add] = await kind.discover('c1');
    f.kube.patchError = new KubeApiError(409, PATH, JSON.stringify(conflictBody));
    const result = await kind.execute(actionOf(add), context());
    expect(f.kube.patches).toHaveLength(1);
    expect(result.verified).toBe(false);
    expect(result.nodes.every((node) => node.status === 'not_sent')).toBe(true);
    expect(result.nodes[0].message).toContain('409');
  });

  it('reports each node that did not take the value, and a node that restarted', async () => {
    const { kind, f } = setup(undeclaredSingle);
    const [add] = await kind.discover('c1');
    const mergePatch = f.kube.mergePatch.bind(f.kube);
    f.kube.mergePatch = async <T>(path: string, body: unknown) => {
      const out = await mergePatch<T>(path, body);
      f.runIds.set(f.nodes[4].id, 'run-new');
      return out;
    };
    const result = await kind.execute(actionOf(add), context());
    expect(result.verified).toBe(false);
    expect(result.warnings.join(' ')).toContain('Restarted unexpectedly: 10.0.0.5:6379');
  });

  it('times out with partial results per node', async () => {
    const { kind, f } = setup(undeclaredSingle);
    const [add] = await kind.discover('c1');
    const result = await kind.execute(actionOf(add), context());
    expect(f.kube.patches).toHaveLength(1);
    expect(result.verified).toBe(false);
    expect(
      result.nodes.filter((node) => node.status === 'done').map((node) => node.address),
    ).toEqual(['10.0.0.2:6379']);
    expect(result.warnings.join(' ')).toMatch(/did not report ConfigApplied.*still reports drift/);
  });

  it('reverts the one drifted node and waits for the operator to drop the drift', async () => {
    const { kind, f, cluster } = setup(undeclaredSingle);
    const [, revert] = await kind.discover('c1');
    const callNode = cluster.callNode.getMockImplementation()!;
    cluster.callNode.mockImplementation(async (c, node, args) => {
      const out = await callNode(c, node, args);
      if (args[1] === 'SET') (f.kube.cr as HyperspikeValkey).status!.configDrift = [];
      return out;
    });
    const result = await kind.execute(actionOf(revert), context());
    expect(result).toMatchObject({
      verified: true,
      nodes: [{ status: 'done', before: '256', after: '128' }],
    });
    const sets = f.calls.filter((call) => call[2] === 'SET');
    expect(sets).toEqual([[f.nodes[1].id, 'CONFIG', 'SET', 'slowlog-max-len', '128']]);
    expect(f.kube.patches).toEqual([]);
  });

  it('rolls a newly added line back by setting the old value, never by removing it', async () => {
    const { kind } = setup(undeclaredSingle);
    const [add] = await kind.discover('c1');
    const done = actionOf(add, {
      state: 'succeeded',
      result: {
        nodes: [
          {
            nodeId: 'n1',
            address: '10.0.0.1:6379',
            status: 'done',
            message: null,
            before: '128',
            after: '256',
            at: 0,
          },
        ],
        verified: true,
        warnings: [],
        operatorPatch: {
          resourceVersionBefore: '1',
          resourceVersionAfter: '2',
          generation: 4,
          diff: '',
        },
      },
    });
    const back = kind.revert(done) as ActionDraft;
    const payload = back.payload as OperatorConfigPayload;
    expect(payload).toMatchObject({
      mode: 'add_to_cr',
      value: '128',
      rollbackFrom: '256',
      applies: 'live',
    });
    expect(payload.extraConfigBefore).toBe('slowlog-log-slower-than 5000\nslowlog-max-len 256\n');
    expect(payload.candidates[0].extraConfigAfter).toBe(
      'slowlog-log-slower-than 5000\nslowlog-max-len 128\n',
    );
    expect(back.reason).toContain('stays');
  });

  it('offers no rollback for a patch that never happened', async () => {
    const { kind } = setup(undeclaredSingle);
    const [add] = await kind.discover('c1');
    expect(
      kind.revert(
        actionOf(add, { state: 'failed', result: { nodes: [], verified: false, warnings: [] } }),
      ),
    ).toBeNull();
  });

  it('marks itself unsupported on an unmanaged connection', async () => {
    const support = await setup(undeclaredSingle, null).kind.support('c1');
    expect(support.issues.map((issue) => issue.reason)).toContain('not_operator_managed');
    expect(support.maxMode).toBe('observe');
  });

  it('sees a connection marked as managed at once, not after the support cache expires', async () => {
    let ref: ConnectionManagedBy | null = null;
    const { f } = setup(undeclaredSingle);
    const drift = new OperatorDriftService({
      kube: f.kube,
      managed: { managedBy: () => ref },
      cluster: clusterOf(f),
      storage: { listActions: async () => ({ items: [], nextCursor: null }) },
    });
    const kind = new OperatorConfigKind({
      drift,
      kube: f.kube,
      cluster: clusterOf(f),
      support: {
        shared: () => ({
          connected: true,
          managedProvider: null,
          agent: false,
          memoryStorage: false,
          signIn: true,
          cloud: false,
        }),
        clusterEnabled: () => true,
        flag: () => true,
      } as never,
      now: () => 0,
    });
    expect((await kind.support('c1')).maxMode).toBe('observe');
    ref = REF;
    expect(await kind.support('c1')).toEqual({ issues: [], maxMode: 'approve' });
  });

  it('ignores the restored state, which carries no drift entry', async () => {
    expect(await setup(restored).kind.discover('c1')).toEqual([]);
  });
});

// The operator's side of a patch: the value on every node, the drift gone, ConfigApplied.
function operatorApplies(f: Fake, value: string, applied: { status: string; message?: string }) {
  const mergePatch = f.kube.mergePatch.bind(f.kube);
  f.kube.mergePatch = async <T>(path: string, body: unknown) => {
    const out = await mergePatch<HyperspikeValkey>(path, body);
    const cr = f.kube.cr as HyperspikeValkey;
    for (const values of f.config.values()) values['slowlog-max-len'] = value;
    cr.status!.configDrift = [];
    cr.status!.conditions = [
      ...cr.status!.conditions!.filter((each) => each.type !== 'ConfigApplied'),
      {
        type: 'ConfigApplied',
        status: applied.status,
        reason: applied.status === 'True' ? 'Applied' : 'Failed',
        message: applied.message,
        observedGeneration: cr.metadata.generation,
      },
    ];
    return out as T;
  };
}

describe('OperatorConfigKind, after review', () => {
  it('proposes nothing when extraConfig sets the directive under its other name', async () => {
    const { kind } = setup(aliasInConfig);
    expect(await kind.discover('c1')).toEqual([]);
    const cr = clone(aliasInConfig) as HyperspikeValkey;
    expect(driftEntriesOf(cr, nodesOf(cr))[0].readOnly).toContain(
      'commandlog-slow-execution-max-len',
    );
  });

  it('leaves out a pod the operator still lists but whose node no longer holds the value', async () => {
    const { kind, f } = setup(undeclaredSingle);
    f.config.get(f.nodes[1].id)!['slowlog-max-len'] = '128';
    expect(await kind.discover('c1')).toEqual([]);
  });

  it('makes a new proposal when extraConfig changes, and a rejection covers only the same drift', async () => {
    const { kind, f } = setup(undeclaredSingle);
    const [before] = await kind.discover('c1');
    (f.kube.cr as HyperspikeValkey).spec!.extraConfig = 'slowlog-log-slower-than 6000\n';
    const [after] = await kind.discover('c1');
    expect(after.findingKey).not.toBe(before.findingKey);
    expect(kind.replaces(actionOf(before, { state: 'proposed' }), after)).toBe(true);
    expect(kind.rejectionCovers(actionOf(before, { state: 'rejected' }), after)).toBe(true);
    f.config.get(f.nodes[1].id)!['slowlog-max-len'] = '512';
    (f.kube.cr as HyperspikeValkey).status!.configDrift![0].live = '512';
    const [other] = await kind.discover('c1');
    expect(kind.rejectionCovers(actionOf(before, { state: 'rejected' }), other)).toBe(false);
  });

  it('goes stale when a deployment tool starts managing the resource', async () => {
    const { kind, f } = setup(undeclaredSingle);
    const [add] = await kind.discover('c1');
    (f.kube.cr as HyperspikeValkey).metadata.annotations = {
      'kubectl.kubernetes.io/last-applied-configuration': '{}',
    };
    expect(await kind.validate(actionOf(add, { state: 'proposed' }))).toEqual([
      { kind: 'stale', detail: expect.stringContaining('kubectl apply manages the resource now') },
    ]);
  });

  it('does not patch when a drifted node holds another value by run time', async () => {
    const { kind, f } = setup(undeclaredSingle);
    const [add] = await kind.discover('c1');
    f.config.get(f.nodes[1].id)!['slowlog-max-len'] = '128';
    const result = await kind.execute(actionOf(add), context());
    expect(f.kube.patches).toEqual([]);
    expect(result.verified).toBe(false);
    expect(result.warnings[0]).toContain('vk-1 has 128, not 256');
    expect(result.nodes.every((node) => node.status === 'not_sent')).toBe(true);
  });

  it('reads the resource again when the answer to the patch is lost, and goes on when it holds it', async () => {
    const { kind, f } = setup(undeclaredSingle);
    const [add] = await kind.discover('c1');
    operatorApplies(f, '256', { status: 'True' });
    const applied = f.kube.mergePatch.bind(f.kube);
    f.kube.mergePatch = async <T>(path: string, body: unknown) => {
      await applied<T>(path, body);
      throw new KubeUnreachableError('socket hang up');
    };
    const result = await kind.execute(actionOf(add), context());
    expect(result.verified).toBe(true);
    expect(result.warnings[0]).toContain(
      'answer was lost (socket hang up), but the resource holds it',
    );
    expect(result.operatorPatch?.resourceVersionAfter).not.toBeNull();
  });

  it('never records a lost answer as nothing changed, since the write can still land', async () => {
    const { kind, f } = setup(undeclaredSingle);
    const [add] = await kind.discover('c1');
    f.kube.patchError = new KubeApiError(503, PATH, 'unavailable');
    const result = await kind.execute(actionOf(add), context());
    expect(result.verified).toBe(false);
    expect(result.nodes.every((node) => node.status === 'maybe_sent')).toBe(true);
    expect(result.nodes[0].message).toContain('may still be applied');
    // Offered, and it runs only while extraConfig is what the patch would have left.
    expect(kind.revert(actionOf(add, { state: 'failed', result }))).not.toBeNull();
  });

  it('goes on when a write whose answer was lost shows up a few seconds later', async () => {
    const { kind, f } = setup(undeclaredSingle);
    const [add] = await kind.discover('c1');
    operatorApplies(f, '256', { status: 'True' });
    const applies = f.kube.mergePatch.bind(f.kube);
    const get = f.kube.get.bind(f.kube);
    let pending: unknown = null;
    let reads = 0;
    f.kube.mergePatch = async <T>(_path: string, body: unknown) => {
      pending = body;
      throw new KubeUnreachableError('timed out');
    };
    f.kube.get = async <T>(path: string) => {
      reads += 1;
      // The write lands after the first read that follows the lost answer.
      if (pending && reads === 4) {
        await applies(path, pending);
        pending = null;
      }
      return get<T>(path);
    };
    const result = await kind.execute(actionOf(add), context());
    expect(result.verified).toBe(true);
    expect(result.warnings[0]).toContain('but the resource holds it');
  });

  it('keeps the action unsure, with a rollback, when the resource cannot be read after a lost answer', async () => {
    const { kind, f } = setup(undeclaredSingle);
    const [add] = await kind.discover('c1');
    const applied = f.kube.mergePatch.bind(f.kube);
    f.kube.mergePatch = async <T>(path: string, body: unknown) => {
      await applied<T>(path, body);
      f.kube.cr = new KubeUnreachableError('down');
      throw new KubeUnreachableError('timed out');
    };
    const result = await kind.execute(actionOf(add), context());
    expect(result.verified).toBe(false);
    expect(result.nodes.every((node) => node.status === 'maybe_sent')).toBe(true);
    expect(result.warnings[0]).toContain('may still be applied');
    expect(kind.revert(actionOf(add, { state: 'failed', result }))).not.toBeNull();
  });

  it('succeeds with a warning when ConfigApplied is False for another line', async () => {
    const { kind, f } = setup(undeclaredSingle);
    const [add] = await kind.discover('c1');
    operatorApplies(f, '256', {
      status: 'False',
      message: 'latency-monitor-threshold: invalid value',
    });
    const result = await kind.execute(actionOf(add), context());
    expect(result.verified).toBe(true);
    expect(result.warnings.join(' ')).toContain('ConfigApplied False: latency-monitor-threshold');
  });

  it('does not reuse what an earlier poll read when the resource cannot be read', async () => {
    const { kind, f } = setup(undeclaredSingle);
    const [add] = await kind.discover('c1');
    operatorApplies(f, '256', { status: 'True' });
    const callNode = f.nodes[0];
    let reads = 0;
    const get = f.kube.get.bind(f.kube);
    f.kube.get = async <T>(path: string) => {
      reads += 1;
      // The read right before the change works; every one after it fails.
      if (reads > 1) throw new KubeUnreachableError('down');
      return get<T>(path);
    };
    const result = await kind.execute(actionOf(add), context());
    expect(callNode).toBeDefined();
    expect(result.verified).toBe(false);
  });

  it('patches nothing when a run_id cannot be read before a change that applies live', async () => {
    const { kind, f, cluster } = setup(undeclaredSingle);
    const [add] = await kind.discover('c1');
    const callNode = cluster.callNode.getMockImplementation()!;
    cluster.callNode.mockImplementation(async (c, node, args) =>
      args[0] === 'INFO' && node.id === f.nodes[2].id
        ? ({ status: 'not_sent', message: 'down' } as NodeCommandCall)
        : callNode(c, node, args),
    );
    const result = await kind.execute(actionOf(add), context());
    expect(f.kube.patches).toEqual([]);
    expect(result.warnings[0]).toContain('could not read the run_id of 10.0.0.3:6379');
  });

  it('says a node has the value but no readable run_id, not that it missed the value', async () => {
    const { kind, f, cluster } = setup(undeclaredSingle);
    const [add] = await kind.discover('c1');
    operatorApplies(f, '256', { status: 'True' });
    const callNode = cluster.callNode.getMockImplementation()!;
    cluster.callNode.mockImplementation(async (c, node, args) =>
      args[0] === 'INFO' && node.id === f.nodes[2].id && f.kube.patches.length > 0
        ? ({ status: 'not_sent', message: 'down' } as NodeCommandCall)
        : callNode(c, node, args),
    );
    const result = await kind.execute(actionOf(add), context());
    expect(result.verified).toBe(false);
    expect(result.nodes.find((node) => node.nodeId === f.nodes[2].id)?.status).toBe('maybe_sent');
    expect(result.warnings.join(' ')).toContain('10.0.0.3:6379 has the value, but the run_id');
    expect(result.warnings.join(' ')).not.toContain('did not report');
  });

  it('takes the resourceVersion from a read right before the patch', async () => {
    const { kind, f, cluster } = setup(undeclaredSingle);
    const [add] = await kind.discover('c1');
    operatorApplies(f, '256', { status: 'True' });
    const callNode = cluster.callNode.getMockImplementation()!;
    let bumped = false;
    cluster.callNode.mockImplementation(async (c, node, args) => {
      // The operator writes its status while BetterDB reads the nodes.
      if (args[0] === 'INFO' && !bumped) {
        bumped = true;
        const cr = f.kube.cr as HyperspikeValkey;
        cr.metadata.resourceVersion = String(Number(cr.metadata.resourceVersion) + 5);
      }
      return callNode(c, node, args);
    });
    const result = await kind.execute(actionOf(add), context());
    expect(result.verified).toBe(true);
  });

  it('goes stale when a node joined the cluster since the proposal', async () => {
    const { kind, f } = setup(undeclaredSingle);
    const [add] = await kind.discover('c1');
    f.nodes.push({ ...f.nodes[0], id: 'f'.repeat(40), address: '10.0.0.7:6379' });
    expect(await kind.validate(actionOf(add, { state: 'proposed' }))).toEqual([
      { kind: 'stale', detail: 'The cluster has other nodes than when this was proposed.' },
    ]);
  });

  it('follows a node to its new address when its pod is replaced', async () => {
    const cr = clone(undeclaredSingle) as HyperspikeValkey;
    cr.status!.workload!.operatorVersion = 'v0.9.0';
    const { kind, f } = setup(cr);
    const [add] = await kind.discover('c1');
    operatorApplies(f, '256', { status: 'True' });
    const applies = f.kube.mergePatch.bind(f.kube);
    f.kube.mergePatch = async <T>(path: string, body: unknown) => {
      const out = await applies<T>(path, body);
      f.nodes[0] = { ...f.nodes[0], address: '10.0.9.1:6379' };
      return out;
    };
    const result = await kind.execute(actionOf(add), context());
    expect(result.verified).toBe(true);
    expect(result.nodes.find((node) => node.nodeId === f.nodes[0].id)?.address).toBe(
      '10.0.9.1:6379',
    );
  });

  it('lets a rollback run after a managing tool appeared', async () => {
    const { kind, f } = setup(undeclaredSingle);
    const [add] = await kind.discover('c1');
    operatorApplies(f, '256', { status: 'True' });
    const result = await kind.execute(actionOf(add), context());
    const back = kind.revert(actionOf(add, { state: 'succeeded', result })) as ActionDraft;
    const cr = f.kube.cr as HyperspikeValkey;
    cr.metadata.labels = { 'app.kubernetes.io/instance': 'vk' };
    expect(
      await kind.validate(actionOf(back, { state: 'proposed', revertOf: 'act:op-1' })),
    ).toEqual([]);
  });

  it('holds a rollback back when a release since may restart the pods for it', async () => {
    const { kind, f } = setup(undeclaredSingle);
    const [add] = await kind.discover('c1');
    operatorApplies(f, '256', { status: 'True' });
    const result = await kind.execute(actionOf(add), context());
    const back = kind.revert(actionOf(add, { state: 'succeeded', result })) as ActionDraft;
    (f.kube.cr as HyperspikeValkey).status!.workload!.operatorVersion = 'v0.9.0';
    expect(
      await kind.validate(actionOf(back, { state: 'proposed', revertOf: 'act:op-1' })),
    ).toEqual([{ kind: 'stale', detail: expect.stringContaining('may restart every pod') }]);
  });

  it('patches nothing when its own node read differs from the nodes proposed', async () => {
    const { kind, f, cluster } = setup(undeclaredSingle);
    const [add] = await kind.discover('c1');
    // The gate's read and execute's own check see six nodes; the run's read sees five.
    let reads = 0;
    cluster.readSlotMoves.mockImplementation(async () => {
      reads += 1;
      return { report: null, nodes: reads >= 2 ? f.nodes.slice(0, 5) : f.nodes } as never;
    });
    const result = await kind.execute(actionOf(add), context());
    expect(f.kube.patches).toEqual([]);
    expect(result.warnings[0]).toContain('other nodes than when this was proposed');
  });

  it('does not call a node that restarted unsure as well', async () => {
    const { kind, f } = setup(undeclaredSingle);
    const [add] = await kind.discover('c1');
    operatorApplies(f, '256', { status: 'True' });
    const applies = f.kube.mergePatch.bind(f.kube);
    f.kube.mergePatch = async <T>(path: string, body: unknown) => {
      const out = await applies<T>(path, body);
      f.runIds.set(f.nodes[4].id, 'run-new');
      return out;
    };
    const result = await kind.execute(actionOf(add), context());
    expect(result.warnings.join(' ')).toContain('Restarted unexpectedly: 10.0.0.5:6379');
    expect(result.warnings.join(' ')).not.toContain('run_id could not be read');
  });

  it('makes a new proposal when the cluster has other nodes', async () => {
    const { kind, f } = setup(undeclaredSingle);
    const [before] = await kind.discover('c1');
    f.nodes.push({ ...f.nodes[0], id: 'f'.repeat(40), address: '10.0.0.7:6379' });
    const [after] = await kind.discover('c1');
    expect(after.findingKey).not.toBe(before.findingKey);
  });

  it('makes a new proposal when a managing tool appears, so the old one does not sit stale', async () => {
    const { kind, f } = setup(undeclaredSingle);
    const [before] = await kind.discover('c1');
    (f.kube.cr as HyperspikeValkey).metadata.annotations = {
      'kubectl.kubernetes.io/last-applied-configuration': '{}',
    };
    const [after] = await kind.discover('c1');
    expect(after.findingKey).not.toBe(before.findingKey);
    expect(kind.replaces(actionOf(before, { state: 'proposed' }), after)).toBe(true);
  });

  it("names the moved node in each node's message when the drift changed by run time", async () => {
    const { kind, f } = setup(undeclaredSingle);
    const [add] = await kind.discover('c1');
    f.config.get(f.nodes[1].id)!['slowlog-max-len'] = '128';
    const result = await kind.execute(actionOf(add), context());
    expect(result.nodes[0].message).toContain('vk-1 has 128, not 256');
  });

  it('does not fail on a restart when the operator release may restart pods', async () => {
    const cr = clone(undeclaredSingle) as HyperspikeValkey;
    cr.status!.workload!.operatorVersion = 'v0.9.0';
    const { kind, f } = setup(cr);
    const [add] = await kind.discover('c1');
    expect((add.payload as OperatorConfigPayload).applies).toBe('may_restart');
    operatorApplies(f, '256', { status: 'True' });
    const applied = f.kube.mergePatch.bind(f.kube);
    f.kube.mergePatch = async <T>(path: string, body: unknown) => {
      const out = await applied<T>(path, body);
      for (const node of f.nodes) f.runIds.set(node.id, `restarted-${node.id}`);
      return out;
    };
    const result = await kind.execute(actionOf(add), context());
    expect(result.verified).toBe(true);
  });

  it('sets the node back without waiting for the operator, which drops the entry later', async () => {
    const { kind, f } = setup(undeclaredSingle);
    const [, revert] = await kind.discover('c1');
    let reads = 0;
    const get = f.kube.get.bind(f.kube);
    f.kube.get = async <T>(path: string) => {
      reads += 1;
      return get<T>(path);
    };
    const result = await kind.execute(actionOf(revert), context());
    expect(result).toMatchObject({ verified: true, nodes: [{ status: 'done', after: '128' }] });
    // The read right before the change only: no polling for the operator's next check.
    expect(reads).toBe(1);
    // The entry the operator still lists is not proposed again: the node holds 128 now.
    expect(await kind.discover('c1')).toEqual([]);
  });

  it('keeps the diff of an edit that does not change the line count honest', () => {
    const edit = setExtraConfigDirective('a 1\nslowlog-max-len 1\nc 3\n', 'slowlog-max-len', '2');
    expect(edit.ok && edit.diff).toBe(
      '@@ -1,3 +1,3 @@\n a 1\n-slowlog-max-len 1\n+slowlog-max-len 2\n c 3',
    );
  });
});
