import {
  IncidentTimelineBuilder,
  RecoveryProbe,
  incidentStartOf,
  sourceMatches,
} from '../incident-timeline';
import '../incident-sequence-rules';
import { SequenceRule, getSequenceRules } from '../sequence-rules';
import { AnomalyEvent, AnomalyPattern, AnomalySeverity, AnomalyType, MetricType } from '../types';

const T0 = 1_700_000_000_000;
const MIN = 60_000;
const NODE_A = '10.0.0.1:6379';
const NODE_B = '10.0.0.2:6379';
const neverRecovers: RecoveryProbe = () => null;

const ID_A = 'a'.repeat(40);
const ID_B = 'b'.repeat(40);
const ID_C = 'c'.repeat(40);
const ID_REPLICA_A = 'd'.repeat(40);
const primary = (nodeId: string, shardId?: string) => ({
  nodeId,
  address: `10.0.0.${nodeId.charCodeAt(0) - 96}:6379`,
  role: 'primary' as const,
  ...(shardId ? { shardId } : {}),
});
const ON_A = primary(ID_A);
const ON_B = primary(ID_B);
const ON_C = primary(ID_C);

let seq = 0;
function event(
  metricType: MetricType,
  at: number,
  {
    connectionId = 'seed',
    nodeAddr,
    node = ON_A,
    peerNode,
  }: {
    connectionId?: string;
    nodeAddr?: string;
    node?: AnomalyEvent['node'] | null;
    peerNode?: AnomalyEvent['peerNode'];
  } = {},
): AnomalyEvent {
  seq++;
  return {
    id: `evt-${String(seq).padStart(3, '0')}`,
    timestamp: T0 + at,
    metricType,
    anomalyType: AnomalyType.SPIKE,
    // split_brain takes a divergence only when it is critical: a slot owner dispute.
    severity:
      metricType === MetricType.TOPOLOGY_DIVERGENCE
        ? AnomalySeverity.CRITICAL
        : AnomalySeverity.WARNING,
    value: 1,
    baseline: 0,
    stdDev: 0,
    zScore: 4,
    threshold: 3,
    message: 'msg',
    resolved: false,
    connectionId,
    ...(nodeAddr ? { nodeAddr } : {}),
    ...(node ? { node } : {}),
    ...(peerNode ? { peerNode } : {}),
  };
}

// 'reader', 'seed' and 'node-b' are connections of one cluster; 'elsewhere' belongs to another.
const clusterOf = (connectionId: string) => (connectionId === 'elsewhere' ? 'other' : 'cluster');

function incidentsOf(events: AnomalyEvent[]) {
  return new IncidentTimelineBuilder({}, clusterOf, getSequenceRules).build(
    events,
    T0 + 60 * MIN,
    neverRecovers,
  );
}

function patternsOf(events: AnomalyEvent[]) {
  return incidentsOf(events).flatMap((incident) => incident.matchedPatterns);
}

const baseRule: SequenceRule = {
  pattern: AnomalyPattern.BATCH_JOB,
  steps: [[MetricType.OPS_PER_SEC], [MetricType.MEMORY_USED]],
  maxSpanMs: MIN,
  diagnosis: 'd',
  recommendations: [],
};

describe('sequence rule source scope', () => {
  beforeEach(() => {
    seq = 0;
  });

  describe('sourceMatches', () => {
    const onA = { connectionId: 'seed', nodeAddr: NODE_A };
    const onB = { connectionId: 'seed', nodeAddr: NODE_B };
    const elsewhere = { connectionId: 'node-b', nodeAddr: NODE_A };

    it('needs the same connection and node for sameConnection', () => {
      const rule = { ...baseRule, sameConnection: true };

      expect(sourceMatches(rule, onA, { ...onA })).toBe(true);
      expect(sourceMatches(rule, onA, onB)).toBe(false);
      expect(sourceMatches(rule, onA, elsewhere)).toBe(false);
    });

    it('takes any source without sameConnection', () => {
      expect(sourceMatches(baseRule, onA, onB)).toBe(true);
      expect(sourceMatches(baseRule, onA, elsewhere)).toBe(true);
    });

    describe('sameShard', () => {
      const rule = { ...baseRule, sameShard: true };
      const at = (nodeId: string, shardId?: string) => ({
        connectionId: 'seed',
        node: { nodeId, ...(shardId ? { shardId } : {}) },
      });

      it('takes the same node', () => {
        expect(sourceMatches(rule, at('a'), at('a'))).toBe(true);
      });

      it('takes two nodes of one shard id', () => {
        expect(sourceMatches(rule, at('a', 's1'), at('r', 's1'))).toBe(true);
      });

      it('takes the peer node of a migration', () => {
        const migration = { connectionId: 'seed', node: { nodeId: 'a' }, peerNode: { nodeId: 'b' } };

        expect(sourceMatches(rule, migration, at('b'))).toBe(true);
        expect(sourceMatches(rule, at('b'), migration)).toBe(true);
      });

      it('refuses nodes with no shard in common', () => {
        expect(sourceMatches(rule, at('a', 's1'), at('b', 's2'))).toBe(false);
        expect(sourceMatches(rule, at('a'), at('b'))).toBe(false);
      });

      it('refuses an event whose node is not known', () => {
        expect(sourceMatches(rule, at('a'), { connectionId: 'seed' })).toBe(false);
        expect(sourceMatches(rule, { connectionId: 'seed' }, at('a'))).toBe(false);
      });

      it('needs the connection too when the rule sets sameConnection', () => {
        const both = { ...rule, sameConnection: true };

        expect(sourceMatches(both, { ...at('a'), nodeAddr: 'x' }, { ...at('a'), nodeAddr: 'y' })).toBe(false);
        expect(sourceMatches(both, at('a'), at('a'))).toBe(true);
      });
    });
  });

  describe('cluster events filed under different connections', () => {
    it('takes into split_brain a failover churn on the seed beside a divergence on the reader', () => {
      const events = [
        event(MetricType.TOPOLOGY_DIVERGENCE, 0, { connectionId: 'reader' }),
        event(MetricType.FAILOVER_CHURN, MIN),
      ];
      const [incident] = incidentsOf(events);

      expect(incident.matchedPatterns).toEqual([AnomalyPattern.SPLIT_BRAIN]);
      expect(incident.sequenceMatches[0].anomalyIds).toEqual(events.map((e) => e.id));
    });

    it('matches hot_shard_latency from a hot shard on the seed and a P99 rise read by the node itself', () => {
      const events = [
        event(MetricType.HOT_SHARD, 0, { nodeAddr: NODE_A }),
        event(MetricType.COMMAND_P99, 4 * MIN, { connectionId: 'node-a', nodeAddr: NODE_A }),
      ];

      expect(patternsOf(events)).toEqual([AnomalyPattern.HOT_SHARD_LATENCY]);
    });

    it('takes in an optional signal from a third connection after a quiet gap', () => {
      const events = [
        event(MetricType.TOPOLOGY_DIVERGENCE, 0, { connectionId: 'reader' }),
        event(MetricType.FAILOVER_CHURN, MIN),
        event(MetricType.REPLICATION_ROLE, 6 * MIN, { connectionId: 'node-b' }),
      ];
      const incidents = incidentsOf(events);

      expect(incidents).toHaveLength(1);
      expect(incidents[0].sequenceMatches[0].anomalyIds).toEqual(events.map((e) => e.id));
    });
  });

  describe('same shard', () => {
    const hotShard = AnomalyPattern.HOT_SHARD_LATENCY;
    const redirects = AnomalyPattern.MIGRATION_REDIRECTS;
    const migration = { node: ON_A, peerNode: { nodeId: ID_B } };

    it('does not match a hot shard and a P99 rise on another shard', () => {
      const events = [
        event(MetricType.HOT_SHARD, 0),
        event(MetricType.COMMAND_P99, MIN, { connectionId: 'node-b', node: ON_B }),
      ];

      expect(patternsOf(events)).toEqual([]);
    });

    it('does not join a P99 rise on another shard to a hot shard 9 minutes later', () => {
      const events = [
        event(MetricType.COMMAND_P99, 0, { connectionId: 'node-b', node: ON_B }),
        event(MetricType.HOT_SHARD, 9 * MIN),
      ];

      expect(patternsOf(events)).not.toContain(hotShard);
    });

    it('matches a P99 rise on a replica of the hot shard', () => {
      const events = [
        event(MetricType.HOT_SHARD, 0, { node: primary(ID_A, 'shard-a') }),
        event(MetricType.COMMAND_P99, MIN, {
          connectionId: 'node-a',
          node: { ...primary(ID_REPLICA_A, 'shard-a'), role: 'replica' },
        }),
      ];

      expect(patternsOf(events)).toEqual([hotShard]);
    });

    it('does not match a P99 rise on a node that is not known', () => {
      const events = [
        event(MetricType.HOT_SHARD, 0),
        event(MetricType.COMMAND_P99, MIN, { node: null }),
      ];

      expect(patternsOf(events)).toEqual([]);
    });

    it('leaves out an optional signal from another shard', () => {
      const events = [
        event(MetricType.HOT_SHARD, 0),
        event(MetricType.COMMAND_P99, MIN),
        event(MetricType.ERROR_REPLIES, 90_000, { connectionId: 'node-b', node: ON_B }),
      ];
      const [incident] = incidentsOf(events);

      expect(incident.sequenceMatches[0].anomalyIds).toEqual([events[0].id, events[1].id]);
    });

    it.each([
      ['its source', ON_A],
      ['its target', ON_B],
    ])('matches migration_redirects from errors on %s', (_, node) => {
      const events = [
        event(MetricType.SLOT_MIGRATION, 0, migration),
        event(MetricType.ERROR_REPLIES, MIN, { connectionId: `node-${node.nodeId[0]}`, node }),
      ];

      expect(patternsOf(events)).toEqual([redirects]);
    });

    it('does not match migration_redirects from a P99 rise on a third node', () => {
      const events = [
        event(MetricType.SLOT_MIGRATION, 0, migration),
        event(MetricType.COMMAND_P99, MIN, { connectionId: 'node-c', node: ON_C }),
      ];

      expect(patternsOf(events)).toEqual([]);
    });

    it('counts only the source of a migration read back without its peer', () => {
      const events = [
        event(MetricType.SLOT_MIGRATION, 0, { node: ON_A }),
        event(MetricType.COMMAND_P99, MIN, { connectionId: 'node-b', node: ON_B }),
      ];

      expect(patternsOf(events)).toEqual([]);
    });

    describe('an optional signal checked against the first step', () => {
      const migrationAB = () => event(MetricType.SLOT_MIGRATION, 0, { node: ON_A, peerNode: { nodeId: ID_B } });
      const errorsOnB = () => event(MetricType.ERROR_REPLIES, MIN, { connectionId: 'node-b', node: ON_B });

      it('takes a retry on the source after errors on the target, in one incident', () => {
        const events = [
          migrationAB(),
          errorsOnB(),
          event(MetricType.RETRY_AMPLIFICATION, 12 * MIN, { connectionId: 'node-a', node: ON_A }),
        ];
        const incidents = incidentsOf(events);

        expect(incidents).toHaveLength(1);
        expect(incidents[0].sequenceMatches[0].pattern).toBe(redirects);
        expect(incidents[0].sequenceMatches[0].anomalyIds).toContain(events[2].id);
      });

      it('does not take a retry on a third node', () => {
        const events = [
          migrationAB(),
          errorsOnB(),
          event(MetricType.RETRY_AMPLIFICATION, 12 * MIN, { connectionId: 'node-c', node: ON_C }),
        ];
        const [incident] = incidentsOf(events);

        expect(incident.sequenceMatches[0].anomalyIds).not.toContain(events[2].id);
      });
    });

    it('still takes signals from other shards into split_brain', () => {
      const events = [
        event(MetricType.TOPOLOGY_DIVERGENCE, 0, { node: ON_A }),
        event(MetricType.FAILOVER_CHURN, MIN, { node: ON_B }),
      ];
      const [incident] = incidentsOf(events);

      expect(incident.sequenceMatches[0].anomalyIds).toEqual(events.map((e) => e.id));
    });

    it('does not take a signal from another cluster into split_brain', () => {
      const events = [
        event(MetricType.TOPOLOGY_DIVERGENCE, 0),
        event(MetricType.FAILOVER_CHURN, MIN, { connectionId: 'elsewhere' }),
      ];
      const matched = incidentsOf(events).flatMap((incident) =>
        incident.sequenceMatches.flatMap((match) => match.anomalyIds),
      );

      expect(matched).toEqual([events[0].id]);
    });

    describe('once the hot shard has left the event cache', () => {
      const startAfterEviction = (node: AnomalyEvent['node']) => {
        const [incident] = new IncidentTimelineBuilder({}, () => 'cluster', getSequenceRules).build(
          [event(MetricType.COMMAND_P99, 6 * MIN, { connectionId: 'node-x', node })],
          T0 + 20 * MIN,
          neverRecovers,
          [
            {
              scopeId: 'cluster',
              startedAt: T0,
              anomalyId: 'evicted',
              members: [
                {
                  metricType: MetricType.HOT_SHARD,
                  connectionId: 'seed',
                  timestamp: T0,
                  node: { nodeId: ID_A },
                },
              ],
            },
          ],
          new Map([['seed', T0 + MIN]]),
        );
        return incidentStartOf(incident.incidentId);
      };

      it('keeps a P99 rise on its shard in its incident', () => {
        expect(startAfterEviction(ON_A)).toBe(T0);
      });

      it('starts a new incident for a P99 rise on another shard', () => {
        expect(startAfterEviction(ON_B)).toBe(T0 + 6 * MIN);
      });
    });
  });

  const clusterChains: [AnomalyPattern, MetricType, MetricType][] = [
    [AnomalyPattern.HOT_SHARD_LATENCY, MetricType.HOT_SHARD, MetricType.COMMAND_P99],
    [AnomalyPattern.MIGRATION_REDIRECTS, MetricType.SLOT_MIGRATION, MetricType.ERROR_REPLIES],
    [AnomalyPattern.MEMBERSHIP_FAILOVER, MetricType.GHOST_MEMBERSHIP, MetricType.FAILOVER_CHURN],
  ];

  describe.each(clusterChains)('%s', (pattern, first, second) => {
    it('matches across connections of one cluster', () => {
      const events = [
        event(first, 0, { connectionId: 'reader' }),
        event(second, MIN, { connectionId: 'node-b' }),
      ];

      expect(patternsOf(events)).toEqual([pattern]);
    });

    it('does not chain two clusters', () => {
      const events = [event(first, 0), event(second, MIN, { connectionId: 'elsewhere' })];

      expect(patternsOf(events)).toEqual([]);
    });
  });
});
