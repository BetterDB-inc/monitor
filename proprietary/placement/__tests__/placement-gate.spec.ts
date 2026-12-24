import { defaultPlacementSettings, type PlacementSettings } from '@betterdb/shared';
import {
  insideMaintenanceWindow,
  placementGate,
  type PlacementGateFacts,
  type PlacementGateNode,
} from '../placement-gate';
import type { PlacementExportFacts } from '../placement-export-buffer';

const NOW = Date.UTC(2026, 10, 25, 12, 0);
const FIRED_AT = NOW - 10 * 60_000;
const SENT_AT = NOW - 5 * 60_000;

type Place =
  | 'source primary'
  | 'source replica'
  | 'target primary'
  | 'target replica'
  | 'unrelated';

const PLACES: Record<Place, { nodeId: string; scope: 'source' | 'target' | null }> = {
  'source primary': { nodeId: 's1', scope: 'source' },
  'source replica': { nodeId: 's2', scope: 'source' },
  'target primary': { nodeId: 't1', scope: 'target' },
  'target replica': { nodeId: 't2', scope: 'target' },
  unrelated: { nodeId: 'u1', scope: null },
};

const ALL_PLACES = Object.keys(PLACES) as Place[];

function node(id: string, shardId: string, port: number): PlacementGateNode {
  return {
    id,
    address: `10.0.0.${port}:7000`,
    role: id === shardId ? 'master' : 'replica',
    state: 'healthy',
    shardId,
    collected: true,
    epochChanged: false,
  };
}

function facts(change: (facts: PlacementGateFacts) => void = () => {}): PlacementGateFacts {
  const nodes = [
    node('s1', 's1', 1),
    node('s2', 's1', 2),
    node('t1', 't1', 3),
    node('t2', 't1', 4),
    node('u1', 'u1', 5),
    node('u2', 'u1', 6),
  ];
  const each = <T>(value: T) => Object.fromEntries(nodes.map((n) => [n.id, value]));
  const built: PlacementGateFacts = {
    nodes,
    clusterStateOk: true,
    migrations: 'none',
    openEvents: [],
    incidents: [],
    incidentHistoryFrom: null,
    persistence: each({ forkRunning: false }),
    replication: {
      s1: { replicasInSync: true },
      t1: { replicasInSync: true },
      u1: { replicasInSync: true },
    },
    pingP50Ms: each(1),
    memory: each({ usedBytes: 0, maxBytes: 0, policy: 'noeviction' }),
    budget: { jobsUsed: 0, bytesUsed: 0 },
    paused: false,
    supported: true,
    sourceShardId: 's1',
    targetShardIds: ['t1'],
    moveCount: 1,
    moveBytes: 0,
    sourceTriggerFiredAt: FIRED_AT,
    quarantinedShardIds: [],
    staleClients: null,
    churnSlots: null,
    actionMoves: [],
    levelFirings: [],
    unreadable: [],
  };
  change(built);
  return built;
}

function nodeOf(built: PlacementGateFacts, id: string): PlacementGateNode {
  const found = built.nodes.find((each) => each.id === id);
  if (!found) throw new Error(`no node ${id}`);
  return found;
}

const settings = (change: Partial<PlacementSettings> = {}): PlacementSettings => ({
  ...defaultPlacementSettings(),
  ...change,
});

const gate = (
  built: PlacementGateFacts,
  purpose: 'approve' | 'auto' | 'rollback' = 'approve',
  policy = settings(),
) => placementGate(built, policy, NOW, purpose);

const kindsOf = (result: ReturnType<typeof gate>) =>
  result.blockers.map((blocker) => `${blocker.kind}:${blocker.scope}:${blocker.nodeId ?? ''}`);

describe('placementGate', () => {
  it('allows a plan on a healthy cluster with every node collected', () => {
    expect(gate(facts())).toEqual({ allowed: true, blockers: [], warnings: [] });
    expect(gate(facts(), 'auto')).toEqual({ allowed: true, blockers: [], warnings: [] });
  });

  describe('open detector events on a node', () => {
    const cases: Array<[string, string, Place[]]> = [
      ['failover_churn', 'failover', ALL_PLACES],
      ['replication_role', 'failover', ALL_PLACES],
      ['lagging_promotion', 'failover', ALL_PLACES],
      ['persistence_child', 'fork', ALL_PLACES],
      ['fork_memory_risk', 'fork', ALL_PLACES],
      ['command_p99', 'latency', ALL_PLACES],
      [
        'replication_divergence',
        'replication_divergence',
        ['source replica', 'target replica', 'unrelated'],
      ],
    ];
    const rows = cases.flatMap(([metricType, kind, places]) =>
      places.flatMap((place) =>
        (['open', 'closed'] as const).flatMap((state) =>
          [true, false].map((collected) => ({ metricType, kind, place, state, collected })),
        ),
      ),
    );

    it.each(rows)(
      '$metricType $state on the $place (collected: $collected)',
      ({ metricType, kind, place, state, collected }) => {
        const { nodeId, scope } = PLACES[place];
        const built = facts((f) => {
          nodeOf(f, nodeId).collected = collected;
          if (state === 'open')
            f.openEvents.push({ metricType, nodeId, openedAt: FIRED_AT - 60_000 });
        });
        const result = gate(built);
        const blocks = state === 'open' && collected && scope !== null;
        expect(kindsOf(result)).toEqual(blocks ? [`${kind}:${scope}:${nodeId}`] : []);
        expect(result.allowed).toBe(!blocks);
      },
    );

    it('blocks on an open replication_divergence only when it is on a replica', () => {
      const built = facts((f) => {
        f.openEvents.push({ metricType: 'replication_divergence', nodeId: 's1', openedAt: NOW });
      });
      expect(gate(built).allowed).toBe(true);
    });

    it('blocks the whole cluster on a node event that names no node', () => {
      const built = facts((f) => {
        f.openEvents.push({ metricType: 'failover_churn', nodeId: null, openedAt: NOW });
      });
      expect(kindsOf(gate(built))).toEqual(['failover:cluster:']);
    });
  });

  describe('fresh reads and stand-ins', () => {
    type Read = 'epoch' | 'persistence' | 'ping' | 'replication';
    const apply = (
      f: PlacementGateFacts,
      read: Read,
      nodeId: string,
      state: 'open' | 'unknown',
    ) => {
      const target = nodeOf(f, nodeId);
      if (read === 'epoch') target.epochChanged = state === 'open' ? true : null;
      if (read === 'persistence')
        f.persistence[nodeId] = state === 'open' ? { forkRunning: true } : null;
      if (read === 'ping') f.pingP50Ms[nodeId] = state === 'open' ? 80 : null;
      if (read === 'replication')
        f.replication[target.shardId] = state === 'open' ? { replicasInSync: false } : null;
    };
    const kindOf: Record<Read, string> = {
      epoch: 'failover',
      persistence: 'fork',
      ping: 'latency',
      replication: 'replication_divergence',
    };
    const rows = (['epoch', 'persistence', 'ping', 'replication'] as Read[]).flatMap((read) =>
      ALL_PLACES.flatMap((place) =>
        (['open', 'closed', 'unknown'] as const).flatMap((state) =>
          [true, false].map((collected) => ({ read, place, state, collected })),
        ),
      ),
    );

    it.each(rows)(
      '$read $state on the $place (collected: $collected)',
      ({ read, place, state, collected }) => {
        const { nodeId, scope } = PLACES[place];
        const built = facts((f) => {
          nodeOf(f, nodeId).collected = collected;
          if (state !== 'closed') apply(f, read, nodeId, state);
        });
        const target = nodeOf(built, nodeId);
        const read_ =
          read === 'epoch'
            ? !collected
            : read === 'replication'
              ? !collected && target.role === 'replica'
              : true;
        const blockedNode = read === 'replication' ? target.shardId : nodeId;
        const expected =
          state === 'closed' || scope === null || !read_
            ? []
            : [`${state === 'open' ? kindOf[read] : 'unknown'}:${scope}:${blockedNode}`];
        expect(kindsOf(gate(built))).toEqual(expected);
      },
    );

    it('uses the 50 ms floor when abortLatencyMs is lower, and abortLatencyMs above it', () => {
      const slow = facts((f) => {
        f.pingP50Ms.t1 = 40;
      });
      expect(gate(slow, 'approve', settings({ abortLatencyMs: 10 })).allowed).toBe(true);
      const slower = facts((f) => {
        f.pingP50Ms.t1 = 120;
      });
      expect(gate(slower, 'approve', settings({ abortLatencyMs: 100 })).blockers).toEqual([
        expect.objectContaining({ kind: 'latency', scope: 'target', nodeId: 't1' }),
      ]);
    });

    it('reads a shard missing from the cluster view as unknown', () => {
      const built = facts((f) => {
        f.nodes = f.nodes.filter((each) => each.shardId !== 't1');
      });
      expect(kindsOf(gate(built))).toEqual(['unknown:target:t1']);
    });
  });

  describe('cluster-wide blockers', () => {
    it.each([
      [
        'a failed node anywhere',
        (f: PlacementGateFacts) => (nodeOf(f, 'u2').state = 'failed'),
        'unhealthy_node:cluster:u2',
      ],
      [
        'a suspect node anywhere',
        (f: PlacementGateFacts) => (nodeOf(f, 's2').state = 'suspect'),
        'unhealthy_node:cluster:s2',
      ],
      [
        'a running migration',
        (f: PlacementGateFacts) => (f.migrations = 'running'),
        'migration_running:cluster:',
      ],
      [
        'migrations that cannot be read',
        (f: PlacementGateFacts) => (f.migrations = 'unknown'),
        'unknown:cluster:',
      ],
      [
        'a cluster state that is not ok',
        (f: PlacementGateFacts) => (f.clusterStateOk = false),
        'cluster_state:cluster:',
      ],
      [
        'a cluster state that cannot be read',
        (f: PlacementGateFacts) => (f.clusterStateOk = null),
        'unknown:cluster:',
      ],
      [
        'a budget with no jobs left',
        (f: PlacementGateFacts) => (f.budget.jobsUsed = 4),
        'budget:cluster:',
      ],
      [
        'a plan with more moves than the budget has left',
        (f: PlacementGateFacts) => {
          f.budget.jobsUsed = 3;
          f.targetShardIds = ['t1', 'u1'];
          f.moveCount = 2;
        },
        'budget:cluster:',
      ],
      [
        'two moves to one target with one job left',
        (f: PlacementGateFacts) => {
          f.budget.jobsUsed = 3;
          f.moveCount = 2;
        },
        'budget:cluster:',
      ],
      [
        'a budget with no bytes left',
        (f: PlacementGateFacts) => {
          f.budget.bytesUsed = 2 * 1024 ** 3;
          f.moveBytes = 1;
        },
        'budget:cluster:',
      ],
      [
        'a move whose own bytes do not fit in the bytes left',
        (f: PlacementGateFacts) => {
          f.budget.bytesUsed = 2 * 1024 ** 3 - 100;
          f.moveBytes = 101;
        },
        'budget:cluster:',
      ],
      ['a pause', (f: PlacementGateFacts) => (f.paused = true), 'paused:cluster:'],
      ['no support', (f: PlacementGateFacts) => (f.supported = false), 'unsupported:cluster:'],
      [
        'a read that failed',
        (f: PlacementGateFacts) => f.unreadable.push('open events'),
        'unknown:cluster:',
      ],
    ])('blocks on %s', (_, change, expected) => {
      const result = gate(facts(change));
      expect(result.allowed).toBe(false);
      expect(kindsOf(result)).toEqual([expected]);
    });

    it.each([
      ['jobs', (f: PlacementGateFacts) => (f.budget.jobsUsed = 2)],
      [
        'bytes',
        (f: PlacementGateFacts) => {
          f.budget.bytesUsed = 1024 ** 3;
          f.moveBytes = 1;
        },
      ],
    ])("holds Auto to half the hourly %s that Approve may use", (_what, change) => {
      expect(gate(facts(change), 'approve').allowed).toBe(true);
      expect(kindsOf(gate(facts(change), 'auto'))).toEqual(['budget:cluster:']);
    });

    it('lets a plan through that fits in the budget left', () => {
      expect(gate(facts((f) => (f.budget.jobsUsed = 3))).allowed).toBe(true);
    });

    it('lets a move through whose bytes fill the bytes left exactly', () => {
      const result = gate(
        facts((f) => {
          f.budget.bytesUsed = 2 * 1024 ** 3 - 100;
          f.moveBytes = 100;
        }),
      );
      expect(result.allowed).toBe(true);
    });

    it('names a move whose bytes alone are more than an hour allows', () => {
      const result = gate(facts((f) => (f.moveBytes = 3 * 1024 ** 3)));
      expect(result.blockers).toEqual([
        {
          kind: 'budget',
          scope: 'cluster',
          detail:
            'This move would copy about 3072 MiB, more than the 2048 MiB maxBytesPerHour allows in an hour.',
        },
      ]);
    });

    it('names half of maxBytesPerHour for a move too big for Auto', () => {
      const result = gate(
        facts((f) => (f.moveBytes = 1.5 * 1024 ** 3)),
        'auto',
      );
      expect(result.blockers).toEqual([
        {
          kind: 'budget',
          scope: 'cluster',
          detail:
            'This move would copy about 1536 MiB, more than the 1024 MiB that half of maxBytesPerHour allows in an hour in Auto.',
        },
      ]);
    });

    it('says the half of the hourly budget that Auto may use is used up', () => {
      const result = gate(
        facts((f) => (f.budget.jobsUsed = 2)),
        'auto',
      );
      expect(result.blockers.map((each) => each.detail)).toEqual([
        'Half of the hourly migration budget, all that Auto may use, is used up.',
      ]);
    });

    it('names what is left of the half of the hourly budget that Auto may use', () => {
      const result = gate(
        facts((f) => {
          f.budget.jobsUsed = 1;
          f.moveCount = 2;
        }),
        'auto',
      );
      expect(result.blockers.map((each) => each.detail)).toEqual([
        "The plan's 2 moves would go over half of the hourly migration budget, all that Auto may use, which has 1 left.",
      ]);
    });

    it('keeps each cause of the same kind of blocker', () => {
      const result = gate(facts((f) => f.unreadable.push('the open events', 'the open incidents')));
      expect(result.blockers.map((each) => each.detail)).toEqual([
        'Could not read the open events.',
        'Could not read the open incidents.',
      ]);
    });

    it.each(
      [
        'cluster_state',
        'topology_divergence',
        'slot_migration_stuck',
        'orphaned_slot_keys',
        'ghost_membership',
      ].flatMap((metricType) => [null, 'u1', 's1'].map((nodeId) => ({ metricType, nodeId }))),
    )('blocks on an open $metricType event on $nodeId', ({ metricType, nodeId }) => {
      const built = facts((f) => f.openEvents.push({ metricType, nodeId, openedAt: NOW }));
      expect(kindsOf(gate(built))).toEqual([`${metricType}:cluster:`]);
    });

    it('lets a closed cluster-wide event through', () => {
      expect(gate(facts()).allowed).toBe(true);
    });
  });

  it.each([null, 's1', 't1'])(
    'is not held back by a failure domain risk, which is about the layout (node %s)',
    (nodeId) => {
      const open = facts((f) => {
        f.incidents = [
          {
            recovery: 'active',
            patterns: [],
            signals: [{ metricType: 'failure_domain_risk', nodeId, openedAt: NOW }],
          },
        ];
      });
      expect(gate(open, 'auto').allowed).toBe(true);
    },
  );

  describe('a hot source and its own symptoms', () => {
    const symptom =
      (metricType: string, nodeId: string, openedAt: number) => (f: PlacementGateFacts) =>
        f.openEvents.push({ metricType, nodeId, openedAt });

    it.each([
      ['after the trigger fired', FIRED_AT + 60_000, true],
      ['when the trigger fired', FIRED_AT, true],
      ['before the trigger fired', FIRED_AT - 60_000, false],
    ])(
      'lets command_p99 on the source primary through when it opened %s',
      (_, openedAt, allowed) => {
        expect(gate(facts(symptom('command_p99', 's1', openedAt))).allowed).toBe(allowed);
      },
    );

    it('blocks a symptom on the source when the trigger has not fired', () => {
      const built = facts((f) => {
        symptom('command_p99', 's1', NOW)(f);
        f.sourceTriggerFiredAt = null;
      });
      expect(kindsOf(gate(built))).toEqual(['latency:source:s1']);
    });

    it('blocks the same symptom on the target after the trigger fired', () => {
      expect(kindsOf(gate(facts(symptom('command_p99', 't1', NOW))))).toEqual([
        'latency:target:t1',
      ]);
    });

    it('keeps the PING baseline on the source after the trigger fired', () => {
      const built = facts((f) => {
        symptom('command_p99', 's1', NOW)(f);
        f.pingP50Ms.s1 = 90;
      });
      expect(kindsOf(gate(built))).toEqual(['latency:source:s1']);
    });

    const incident =
      (
        recovery: string,
        signals: Array<[string, string | null, number]>,
        patterns: string[] = [],
      ) =>
      (f: PlacementGateFacts) =>
        f.incidents.push({
          recovery,
          patterns,
          signals: signals.map(([metricType, nodeId, openedAt]) => ({
            metricType,
            nodeId,
            openedAt,
          })),
        });

    it.each([
      [
        'only exempt source symptoms after the trigger',
        incident('active', [
          ['cpu_utilization', 's1', NOW],
          ['load_saturation', 's1', NOW],
        ]),
        [],
      ],
      [
        'load on the source from before the trigger, while the trigger fires',
        incident('active', [['cpu_utilization', 's1', FIRED_AT - 1]]),
        [],
      ],
      [
        'an exempt symptom and another signal',
        incident('active', [
          ['cpu_utilization', 's1', NOW],
          ['memory_used', 's1', NOW],
        ]),
        ['incident:source:s1'],
      ],
      [
        'a source symptom on the target',
        incident('recovering', [['cpu_utilization', 't1', NOW]]),
        ['incident:target:t1'],
      ],
      [
        'only ignored signals',
        incident('active', [
          ['hot_shard', 's1', NOW],
          ['slot_migration', 't1', NOW],
          ['placement_action', 't2', NOW],
        ]),
        [],
      ],
      [
        'a degraded incident on a replica',
        incident('degraded', [['memory_used', 't2', NOW]]),
        ['incident:target:t2'],
      ],
      [
        'an incident of unknown recovery',
        incident('unknown', [['memory_used', 's2', NOW]]),
        ['incident:source:s2'],
      ],
      ['an incident on an unrelated node', incident('active', [['memory_used', 'u1', NOW]]), []],
      [
        'an incident that names no node',
        incident('active', [['memory_used', null, NOW]]),
        ['unknown:cluster:'],
      ],
      ['an ignored signal that names no node', incident('active', [['hot_shard', null, NOW]]), []],
      [
        'cluster state changes, which the live cluster state read judges',
        incident('degraded', [
          ['cluster_state', null, NOW - 60_000],
          ['cluster_state', 's1', NOW],
        ]),
        [],
      ],
      [
        'a failover incident on the target',
        incident('active', [['replication_role', 't1', NOW]], ['node_failover']),
        ['failover:target:t1', 'incident:target:t1'],
      ],
    ])('reads an incident with %s', (_, change, expected) => {
      expect(kindsOf(gate(facts(change)))).toEqual(expected);
    });

    const MINUTE = 60_000;
    const SUSTAIN = settings().sustainMinutes * MINUTE;

    it.each([
      [
        'the load that set off the trigger, opened before it fired',
        incident('active', [
          ['ops_per_sec', 's1', FIRED_AT - SUSTAIN - MINUTE],
          ['output_kbps', 's1', FIRED_AT - SUSTAIN - MINUTE],
          ['connections', 's1', FIRED_AT - SUSTAIN - MINUTE],
          ['cpu_utilization', 's1', FIRED_AT - SUSTAIN],
        ]),
        [],
      ],
      [
        'load on the source that is still opening new signals',
        incident('active', [
          ['ops_per_sec', 's1', NOW - MINUTE],
          ['load_saturation', 's1', NOW],
          ['input_kbps', 's1', NOW],
        ]),
        [],
      ],
      [
        'command_p99 on the source from before the trigger',
        incident('active', [['command_p99', 's1', FIRED_AT - 1]]),
        ['incident:source:s1'],
      ],
    ])('lets a firing hot source through with %s', (_, change, expected) => {
      expect(kindsOf(gate(facts(change)))).toEqual(expected);
    });

    it('blocks load on the source that is still moving when the trigger has not fired', () => {
      const built = facts((f) => {
        incident('active', [['ops_per_sec', 's1', NOW - MINUTE]])(f);
        f.sourceTriggerFiredAt = null;
      });
      expect(kindsOf(gate(built))).toEqual(['incident:source:s1']);
    });

    it.each([
      [
        'a connections step the monitor itself caused, quiet for the sustain window',
        incident('active', [
          ['connections', 't1', NOW - SUSTAIN],
          ['connections', 's1', NOW - SUSTAIN - MINUTE],
        ]),
        [],
      ],
      [
        'tiny memory and fragmentation shifts on an idle target, long quiet',
        incident('active', [
          ['memory_used', 't1', NOW - 2 * SUSTAIN],
          ['fragmentation_ratio', 't1', NOW - SUSTAIN - 1],
          ['memory_used', 't2', NOW - SUSTAIN],
        ]),
        [],
      ],
      [
        'a level signal that fired again inside the sustain window',
        incident('active', [
          ['memory_used', 't1', NOW - 2 * SUSTAIN],
          ['memory_used', 't1', NOW - MINUTE],
        ]),
        ['incident:target:t1'],
      ],
      [
        'a level signal that fired again in another incident',
        (f: PlacementGateFacts) => {
          incident('degraded', [['fragmentation_ratio', 't1', NOW - 2 * SUSTAIN]])(f);
          incident('active', [['fragmentation_ratio', 't1', NOW - MINUTE]])(f);
        },
        ['incident:target:t1'],
      ],
      [
        'a long quiet signal that is not a level of load or memory',
        incident('degraded', [
          ['slowlog_last_id', 't1', NOW - 4 * SUSTAIN],
          ['error_replies', 's1', NOW - 4 * SUSTAIN],
          ['evicted_keys', 't2', NOW - 4 * SUSTAIN],
        ]),
        ['incident:source:s1', 'incident:target:t1', 'incident:target:t2'],
      ],
      [
        'a quiet level signal in a failover incident',
        incident('active', [['connections', 't1', NOW - 2 * SUSTAIN]], ['node_failover']),
        ['failover:target:t1', 'incident:target:t1'],
      ],
    ])('reads an incident with %s', (_, change, expected) => {
      expect(kindsOf(gate(facts(change)))).toEqual(expected);
    });

    it.each([
      [5, []],
      [10, ['incident:target:t1']],
    ])(
      'judges a level signal as settled against a sustain window of %i minutes',
      (sustainMinutes, expected) => {
        const built = facts(incident('active', [['connections', 't1', NOW - 6 * MINUTE]]));
        expect(kindsOf(gate(built, 'approve', settings({ sustainMinutes })))).toEqual(expected);
      },
    );

    it('keeps a level signal that recovered inside the sustain window', () => {
      const built = facts((f) => {
        incident('active', [['memory_used', 't1', NOW - 2 * SUSTAIN]])(f);
        f.levelFirings = [{ metricType: 'memory_used', nodeId: 't1', openedAt: NOW - MINUTE }];
      });
      expect(kindsOf(gate(built))).toEqual(['incident:target:t1']);
    });

    it('keeps a level signal whose later recovered firing is inside a longer sustain window', () => {
      const built = facts((f) => {
        incident('active', [['memory_used', 't1', NOW - 180 * MINUTE]])(f);
        f.levelFirings = [{ metricType: 'memory_used', nodeId: 't1', openedAt: NOW - 90 * MINUTE }];
      });
      expect(kindsOf(gate(built, 'approve', settings({ sustainMinutes: 120 })))).toEqual([
        'incident:target:t1',
      ]);
    });

    it('settles a level signal once its recovered firing is also outside the sustain window', () => {
      const built = facts((f) => {
        incident('active', [['memory_used', 't1', NOW - 2 * SUSTAIN]])(f);
        f.levelFirings = [
          { metricType: 'memory_used', nodeId: 't1', openedAt: NOW - 2 * SUSTAIN },
        ];
      });
      expect(kindsOf(gate(built))).toEqual([]);
    });

    it('does not settle a level signal when the firing read stops inside the sustain window', () => {
      const built = facts((f) => {
        incident('active', [['memory_used', 't1', NOW - 180 * MINUTE]])(f);
        f.levelFirings = [
          { metricType: 'memory_used', nodeId: 't1', openedAt: NOW - 180 * MINUTE },
        ];
        f.levelCoveredFrom = NOW - 30 * MINUTE;
      });
      expect(kindsOf(gate(built, 'approve', settings({ sustainMinutes: 120 })))).toEqual([
        'incident:target:t1',
      ]);
    });

    it('settles a level signal when the capped read still covers the sustain window', () => {
      const built = facts((f) => {
        incident('active', [['memory_used', 't1', NOW - 180 * MINUTE]])(f);
        f.levelFirings = [
          { metricType: 'memory_used', nodeId: 't1', openedAt: NOW - 180 * MINUTE },
        ];
        f.levelCoveredFrom = NOW - 180 * MINUTE;
      });
      expect(kindsOf(gate(built, 'approve', settings({ sustainMinutes: 120 })))).toEqual([]);
    });

    const moving =
      (...changes: Array<(f: PlacementGateFacts) => void>) =>
      (f: PlacementGateFacts) => {
        f.actionMoves = [
          { nodeId: 's1', sentAt: SENT_AT },
          { nodeId: 't1', sentAt: SENT_AT },
        ];
        for (const change of changes) change(f);
      };

    it.each([
      [
        'traffic on the nodes of a running move since its first send',
        moving(
          incident('active', [
            ['ops_per_sec', 's1', SENT_AT],
            ['input_kbps', 't1', NOW],
            ['output_kbps', 't1', NOW],
          ]),
        ),
        [],
      ],
      [
        'traffic that opened before the move first sent',
        moving(incident('active', [['ops_per_sec', 't1', SENT_AT - 1]])),
        ['incident:target:t1'],
      ],
      [
        'traffic on a replica of a moved shard',
        moving(incident('active', [['input_kbps', 't2', NOW]])),
        ['incident:target:t2'],
      ],
      [
        'traffic and another signal on a moved node',
        moving(
          incident('active', [
            ['ops_per_sec', 't1', NOW],
            ['memory_used', 't1', NOW],
          ]),
        ),
        ['incident:target:t1'],
      ],
      [
        'CPU on the target of a running move',
        moving(incident('active', [['cpu_utilization', 't1', NOW]])),
        ['incident:target:t1'],
      ],
      [
        'traffic on a failover of a moved node',
        moving(incident('active', [['ops_per_sec', 't1', NOW]], ['node_failover'])),
        ['failover:target:t1', 'incident:target:t1'],
      ],
      [
        'traffic on a target before its own step was sent',
        moving(
          (f) => {
            f.actionMoves = [
              { nodeId: 's1', sentAt: SENT_AT },
              { nodeId: 't1', sentAt: NOW },
            ];
          },
          incident('active', [['input_kbps', 't1', SENT_AT]]),
        ),
        ['incident:target:t1'],
      ],
      [
        'traffic on a node with no running move',
        incident('active', [['ops_per_sec', 't1', NOW]]),
        ['incident:target:t1'],
      ],
    ])('reads move-caused traffic: %s', (_, change, expected) => {
      expect(kindsOf(gate(facts(change)))).toEqual(expected);
    });
  });

  describe('per-shard and per-purpose rules', () => {
    it('blocks an excluded source', () => {
      expect(kindsOf(gate(facts(), 'approve', settings({ excludedShardIds: ['s1'] })))).toEqual([
        'excluded:source:',
      ]);
    });

    it('blocks a move with any slot in cooldown or barred from its target', () => {
      const churn = (cooldown: number, noReturn: number) =>
        gate(facts((f) => (f.churnSlots = { cooldown, noReturn })));
      expect(kindsOf(churn(1, 0))).toEqual(['cooldown:source:']);
      expect(churn(1, 0).blockers[0].detail).toBe('1 slot of this move moved in the last 7 days.');
      expect(kindsOf(churn(0, 2))).toEqual(['no_return:target:']);
      expect(churn(0, 2).blockers[0].detail).toBe(
        '2 slots of this move would go back to a shard they left in the last 7 days.',
      );
      expect(churn(0, 0).allowed).toBe(true);
    });

    const outsideWindow = settings({
      maintenanceWindows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: '02:00', durationMinutes: 60 }],
    });
    const autoOnly: Array<[string, PlacementGateFacts, PlacementSettings, string]> = [
      ['coverage', facts((f) => (nodeOf(f, 't2').collected = false)), settings(), 'coverage'],
      ['quarantined', facts((f) => (f.quarantinedShardIds = ['s1'])), settings(), 'quarantined'],
      ['outside_window', facts(), outsideWindow, 'outside_window'],
      [
        'stale_clients',
        facts(
          (f) =>
            (f.staleClients = {
              actionId: 'action-1',
              verifiedAt: NOW - 60_000,
              rows: [
                {
                  nodeId: 't1',
                  movedPerSecond: 1240.4,
                  beforePerSecond: 0,
                  commandsPerSecond: 19_000,
                  shareOfRequests: 0.06,
                  lastThirdPerSecond: 1200,
                  sustained: true,
                },
              ],
            }),
        ),
        settings(),
        'stale_clients',
      ],
    ];

    it.each(autoOnly)('blocks %s in auto and warns in approve', (_, built, policy, kind) => {
      const auto = gate(built, 'auto', policy);
      expect(auto.allowed).toBe(false);
      expect(auto.blockers.map((each) => each.kind)).toEqual([kind]);
      const approve = gate(built, 'approve', policy);
      expect(approve.allowed).toBe(true);
      expect(approve.warnings.map((each) => each.kind)).toEqual([kind]);
    });

    it('warns, and never blocks, when the incident history was read only back to a cut-off', () => {
      const built = facts((f) => (f.incidentHistoryFrom = Date.parse('2026-11-01T00:00:00.000Z')));
      for (const purpose of ['approve', 'auto'] as const) {
        const result = gate(built, purpose);
        expect(result.allowed).toBe(true);
        expect(result.blockers).toEqual([]);
        expect(result.warnings).toEqual([
          expect.objectContaining({
            kind: 'incident_history',
            scope: 'cluster',
            detail: expect.stringContaining('2026-11-01T00:00:00.000Z'),
          }),
        ]);
      }
    });

    it('names the nodes the monitor does not connect to', () => {
      const built = facts((f) => {
        nodeOf(f, 't2').collected = false;
        nodeOf(f, 's2').collected = false;
      });
      expect(gate(built).warnings).toEqual([
        expect.objectContaining({
          scope: 'source',
          detail: expect.stringContaining('10.0.0.2:7000'),
        }),
        expect.objectContaining({
          scope: 'target',
          detail: expect.stringContaining('10.0.0.4:7000'),
        }),
      ]);
    });

    it('ignores latency on the shard a rollback leaves, and keeps it on the shard it returns to', () => {
      const leaving = facts((f) => (f.pingP50Ms.s1 = 500));
      expect(gate(leaving, 'rollback')).toEqual({ allowed: true, blockers: [], warnings: [] });
      const returning = facts((f) => (f.pingP50Ms.t1 = 500));
      expect(kindsOf(gate(returning, 'rollback'))).toEqual(['latency:target:t1']);
    });

    it('does not hold a rollback on a leaving node too slow to answer PING or INFO', () => {
      const leaving = facts((f) => {
        f.pingP50Ms.s1 = null;
        f.persistence.s1 = null;
      });
      expect(gate(leaving, 'rollback')).toEqual({ allowed: true, blockers: [], warnings: [] });
      const returning = facts((f) => {
        f.pingP50Ms.t1 = null;
        f.persistence.t1 = null;
      });
      expect(kindsOf(gate(returning, 'rollback'))).toEqual([
        'unknown:target:t1',
        'unknown:target:t1',
      ]);
      expect(kindsOf(gate(leaving))).toEqual(['unknown:source:s1', 'unknown:source:s1']);
    });

    it('does not hold a rollback on a leaving primary too slow to answer INFO replication', () => {
      const leaving = facts((f) => {
        nodeOf(f, 's2').collected = false;
        f.replication.s1 = null;
      });
      expect(gate(leaving, 'rollback')).toEqual({ allowed: true, blockers: [], warnings: [] });
      expect(kindsOf(gate(leaving))).toContain('unknown:source:s1');
      const returning = facts((f) => {
        nodeOf(f, 't2').collected = false;
        f.replication.t1 = null;
      });
      expect(kindsOf(gate(returning, 'rollback'))).toEqual(['unknown:target:t1']);
    });

    it('holds a rollback back on what it cannot read', () => {
      const built = facts((f) => {
        f.nodes = [];
        f.migrations = 'unknown';
        f.clusterStateOk = null;
        f.unreadable = ['the open events', 'the cluster nodes'];
      });
      const result = gate(built, 'rollback');
      expect(result.allowed).toBe(false);
      expect(result.blockers.map((each) => each.kind)).toContain('unknown');
    });

    it('keeps only the safety blockers for a rollback', () => {
      const built = facts((f) => {
        f.budget.jobsUsed = 99;
        f.paused = true;
        f.quarantinedShardIds = ['s1'];
        f.staleClients = {
          actionId: 'action-1',
          verifiedAt: NOW - 60_000,
          rows: [
            {
              nodeId: 't1',
              movedPerSecond: 500,
              beforePerSecond: 0,
              commandsPerSecond: 20_000,
              shareOfRequests: 0.02,
              lastThirdPerSecond: 500,
              sustained: true,
            },
          ],
        };
        f.churnSlots = { cooldown: 3, noReturn: 3 };
        f.openEvents.push(
          { metricType: 'ghost_membership', nodeId: null, openedAt: NOW },
          { metricType: 'topology_divergence', nodeId: null, openedAt: NOW },
          { metricType: 'persistence_child', nodeId: 't1', openedAt: NOW },
        );
        f.incidents.push({
          recovery: 'active',
          patterns: [],
          signals: [{ metricType: 'memory_used', nodeId: 't1', openedAt: NOW }],
        });
        nodeOf(f, 't2').collected = false;
      });
      const result = gate(built, 'rollback', outsideWindow);
      expect(kindsOf(result)).toEqual(['topology_divergence:cluster:', 'fork:target:t1']);
      expect(result.warnings).toEqual([]);
    });
  });
});

describe('export buffer', () => {
  const MIB = 1024 ** 2;
  const exportFacts = (measured: boolean): PlacementExportFacts => ({
    sourceAddr: '10.0.0.1:7000',
    sourceShardId: 's1',
    limit: { hardBytes: 256 * MIB, softBytes: 64 * MIB, softSeconds: 60 },
    rate: { bytesPerSecond: 32 * MIB, measured, steps: measured ? 3 : 0 },
    overrun: null,
    sourceWriteBytesPerSecond: 100 * MIB,
    moves: [{ targetShardId: 't1', slots: 50, bytes: 4096 * MIB, writeBytesPerSecond: 4 * MIB }],
  });
  const withExport = (measured: boolean) =>
    facts((f) => {
      f.exportBuffer = exportFacts(measured);
    });

  it.each(['approve', 'auto', 'rollback'] as const)(
    'blocks a measured breach for %s',
    (purpose) => {
      const result = gate(withExport(true), purpose);
      expect(result.allowed).toBe(false);
      expect(kindsOf(result)).toEqual(['export_buffer:source:s1']);
      expect(result.warnings).toEqual([]);
    },
  );

  it.each(['approve', 'auto', 'rollback'] as const)(
    'only warns on an estimated breach for %s',
    (purpose) => {
      const result = gate(withExport(false), purpose);
      expect(result.allowed).toBe(true);
      expect(result.warnings.map((each) => each.kind)).toEqual(
        purpose === 'rollback' ? [] : ['export_buffer_estimate'],
      );
    },
  );

  it('holds Auto, and only warns Approve, while the write stream is not measured yet', () => {
    const warming = facts((f) => {
      f.exportBuffer = { ...exportFacts(true), sourceWriteBytesPerSecond: null };
    });
    const auto = gate(warming, 'auto');
    expect(auto.allowed).toBe(false);
    expect(kindsOf(auto)).toEqual(['export_buffer_warming:source:s1']);
    const approve = gate(warming, 'approve');
    expect(approve.allowed).toBe(true);
    expect(approve.warnings.map((each) => each.kind)).toEqual(['export_buffer_warming']);
    expect(gate(warming, 'rollback').allowed).toBe(true);
  });

  it('keeps Auto held, and only warns Approve, when the backlog is inactive', () => {
    const unmeasured = facts((f) => {
      f.exportBuffer = {
        ...exportFacts(true),
        sourceWriteBytesPerSecond: null,
        sourceWriteStreamUnavailable: true,
      };
    });
    const auto = gate(unmeasured, 'auto');
    expect(auto.allowed).toBe(false);
    expect(kindsOf(auto)).toEqual(['export_buffer_unmeasured:source:s1']);
    const approve = gate(unmeasured, 'approve');
    expect(approve.allowed).toBe(true);
    expect(approve.warnings.map((each) => each.kind)).toEqual(['export_buffer_unmeasured']);
  });

  it('changes nothing when no export facts are given', () => {
    const without = gate(facts());
    expect(without.allowed).toBe(true);
    expect(without.warnings).toEqual([]);
    expect(gate(facts((f) => (f.exportBuffer = null)))).toEqual(without);
  });
});

describe('insideMaintenanceWindow', () => {
  const monday = Date.UTC(2026, 10, 23);
  const at = (day: number, hour: number, minute = 0) =>
    monday + ((day * 24 + hour) * 60 + minute) * 60_000;

  it('reads no windows as any time', () => {
    expect(insideMaintenanceWindow([], at(0, 12))).toBe(true);
  });

  it('reads a window on its UTC day and start', () => {
    const windows = [{ days: [1], start: '02:00', durationMinutes: 60 }];
    expect(insideMaintenanceWindow(windows, at(0, 2, 30))).toBe(true);
    expect(insideMaintenanceWindow(windows, at(0, 3))).toBe(false);
    expect(insideMaintenanceWindow(windows, at(1, 2, 30))).toBe(false);
  });

  it('reads a window that crosses midnight into the next day', () => {
    const windows = [{ days: [0], start: '23:00', durationMinutes: 120 }];
    expect(insideMaintenanceWindow(windows, at(0, 0, 30))).toBe(true);
    expect(insideMaintenanceWindow(windows, at(0, 1, 30))).toBe(false);
  });
});
