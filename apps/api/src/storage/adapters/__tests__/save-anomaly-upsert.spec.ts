import { randomUUID } from 'crypto';
import type { ClusterNodeRef } from '@betterdb/shared';
import { adapters, type AdapterFactory } from './anomaly-storage-adapters';
import type {
  StoragePort,
  StoredAnomalyEvent,
} from '../../../common/interfaces/storage-port.interface';

describe.each<[string, AdapterFactory]>(adapters)(
  'anomaly event upsert (%s)',
  (_name, makeAdapter) => {
    let storage: StoragePort;
    let cleanup: () => Promise<void>;
    const CONN = 'conn-a';
    const ID = randomUUID();
    const CORRELATION_ID = randomUUID();

    const event = (overrides: Partial<StoredAnomalyEvent> = {}): StoredAnomalyEvent => ({
      id: ID,
      timestamp: 1_700_000_000_000,
      metricType: 'command_p99',
      anomalyType: 'spike',
      severity: 'warning',
      value: 900,
      baseline: 300,
      stdDev: 0,
      zScore: 0,
      threshold: 3,
      message: 'P99 regression',
      resolved: false,
      ...overrides,
    });

    const NODE: ClusterNodeRef = {
      nodeId: 'node-a',
      address: '10.0.1.5:6379',
      role: 'primary',
      shardId: 'shard-1',
      availabilityZone: 'eu-west-1a',
    };
    const OTHER_NODE: ClusterNodeRef = { nodeId: 'node-b', address: '10.0.1.7:6379', role: 'replica' };

    const correlated = event({
      correlationId: CORRELATION_ID,
      relatedMetrics: ['cluster_state'],
    });
    const preserved = expect.objectContaining({
      correlationId: CORRELATION_ID,
      relatedMetrics: ['cluster_state'],
    });

    beforeEach(async () => {
      ({ storage, cleanup } = await makeAdapter());
    });

    afterEach(async () => {
      await cleanup();
    });

    it('stores the replica address', async () => {
      await storage.saveAnomalyEvent(event({ replicaAddr: '10.0.0.2:6379' }), CONN);
      await storage.saveAnomalyEvents([event({ id: randomUUID(), replicaAddr: '10.0.0.3:6379' })], CONN);

      const rows = await storage.getAnomalyEvents({ connectionId: CONN });

      expect(rows.map((r) => r.replicaAddr).sort()).toEqual(['10.0.0.2:6379', '10.0.0.3:6379']);
    });

    it('stores the node address and keeps it when a later save omits it', async () => {
      await storage.saveAnomalyEvent(event({ nodeAddr: '10.0.1.5:6379' }), CONN);
      await storage.saveAnomalyEvents([event({ id: randomUUID(), nodeAddr: '10.0.1.7:6379' })], CONN);
      await storage.saveAnomalyEvent(correlated, CONN);

      const rows = await storage.getAnomalyEvents({ connectionId: CONN });

      expect(rows.map((r) => r.nodeAddr).sort()).toEqual(['10.0.1.5:6379', '10.0.1.7:6379']);
    });

    it('keeps the node address when a later batch save omits it', async () => {
      await storage.saveAnomalyEvent(event({ nodeAddr: '10.0.1.5:6379' }), CONN);
      await storage.saveAnomalyEvents([event()], CONN);

      const rows = await storage.getAnomalyEvents({ connectionId: CONN });

      expect(rows.map((r) => r.nodeAddr)).toEqual(['10.0.1.5:6379']);
    });

    it('stores the failing node and keeps it when a later save omits it', async () => {
      await storage.saveAnomalyEvent(event({ node: NODE }), CONN);
      await storage.saveAnomalyEvents([event({ id: randomUUID(), node: OTHER_NODE })], CONN);
      await storage.saveAnomalyEvent(correlated, CONN);
      await storage.saveAnomalyEvents([event()], CONN);

      const rows = await storage.getAnomalyEvents({ connectionId: CONN });

      expect(rows.map((r) => r.node).sort((a, b) => a!.nodeId.localeCompare(b!.nodeId))).toEqual([NODE, OTHER_NODE]);
    });

    it('keeps the node an event was raised with when it is saved again with another', async () => {
      await storage.saveAnomalyEvent(event({ node: NODE }), CONN);
      await storage.saveAnomalyEvent(event({ node: OTHER_NODE }), CONN);
      await storage.saveAnomalyEvents([event({ node: OTHER_NODE })], CONN);

      const [row] = await storage.getAnomalyEvents({ connectionId: CONN });

      expect(row.node).toEqual(NODE);
    });

    it('fills a missing node from a later save', async () => {
      await storage.saveAnomalyEvent(event(), CONN);
      await storage.saveAnomalyEvents([event({ node: NODE })], CONN);

      const [row] = await storage.getAnomalyEvents({ connectionId: CONN });

      expect(row.node).toEqual(NODE);
    });

    it('leaves the node out of an event saved without one', async () => {
      await storage.saveAnomalyEvent(event(), CONN);

      const [row] = await storage.getAnomalyEvents({ connectionId: CONN });

      expect(row.node).toBeUndefined();
    });

    it('stores the retry trigger and keeps it when a later save omits it', async () => {
      await storage.saveAnomalyEvent(event({ retryTrigger: 'churn' }), CONN);
      await storage.saveAnomalyEvents([event({ id: randomUUID(), retryTrigger: 'errors' })], CONN);
      await storage.saveAnomalyEvent(correlated, CONN);
      await storage.saveAnomalyEvents([event()], CONN);

      const rows = await storage.getAnomalyEvents({ connectionId: CONN });

      expect(rows.map((r) => r.retryTrigger).sort()).toEqual(['churn', 'errors']);
    });

    it('stores the dedupe key', async () => {
      await storage.saveAnomalyEvent(event({ dedupeKey: 'a' }), CONN);
      await storage.saveAnomalyEvents([event({ id: randomUUID(), dedupeKey: 'b' })], CONN);

      const rows = await storage.getAnomalyEvents({ connectionId: CONN });

      expect(rows.map((r) => r.dedupeKey).sort()).toEqual(['a', 'b']);
    });

    it('keeps the dedupe key when a later save omits it', async () => {
      await storage.saveAnomalyEvent(event({ dedupeKey: 'a' }), CONN);
      await storage.saveAnomalyEvent(event(), CONN);

      const [row] = await storage.getAnomalyEvents({ connectionId: CONN });

      expect(row.dedupeKey).toBe('a');
    });

    it('stores the detector kind and keeps it when a later save omits it', async () => {
      await storage.saveAnomalyEvent(event({ kind: 'sustained_degradation' }), CONN);
      await storage.saveAnomalyEvent(event(), CONN);
      await storage.saveAnomalyEvents(
        [event({ id: randomUUID(), kind: 'upgrade_regression' })],
        CONN,
      );

      const rows = await storage.getAnomalyEvents({ connectionId: CONN });

      expect(rows.map((r) => r.kind).sort()).toEqual([
        'sustained_degradation',
        'upgrade_regression',
      ]);
    });

    it('fills a missing kind from a later batch save', async () => {
      await storage.saveAnomalyEvent(event(), CONN);
      await storage.saveAnomalyEvents([event({ kind: 'upgrade_regression' })], CONN);

      const [row] = await storage.getAnomalyEvents({ connectionId: CONN });

      expect(row.kind).toBe('upgrade_regression');
    });

    it('stores the regressed commands and the event sequence', async () => {
      const fields = { commands: ['get', 'set'], eventSequence: 7 };
      await storage.saveAnomalyEvent(event(fields), CONN);
      await storage.saveAnomalyEvents([event({ ...fields, id: randomUUID() })], CONN);

      const rows = await storage.getAnomalyEvents({ connectionId: CONN });

      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject(fields);
      expect(rows[1]).toMatchObject(fields);
    });

    it('keeps the commands and the sequence when a later save omits them', async () => {
      await storage.saveAnomalyEvent(event({ commands: ['get'], eventSequence: 7 }), CONN);
      await storage.saveAnomalyEvent(correlated, CONN);

      const [row] = await storage.getAnomalyEvents({ connectionId: CONN });

      expect(row).toMatchObject({ commands: ['get'], eventSequence: 7 });
    });

    it('keeps the replica address when a later save omits it', async () => {
      await storage.saveAnomalyEvent(event({ replicaAddr: '10.0.0.2:6379' }), CONN);
      await storage.saveAnomalyEvent(correlated, CONN);

      const [row] = await storage.getAnomalyEvents({ connectionId: CONN });

      expect(row.replicaAddr).toBe('10.0.0.2:6379');
    });

    it('keeps one row when the same event is saved again with a correlation id', async () => {
      await storage.saveAnomalyEvent(event(), CONN);
      await storage.saveAnomalyEvent({ ...correlated, message: 'changed' }, CONN);

      const rows = await storage.getAnomalyEvents({ connectionId: CONN });

      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual(
        expect.objectContaining({
          correlationId: CORRELATION_ID,
          relatedMetrics: ['cluster_state'],
          message: 'changed',
        }),
      );
    });

    it('takes the grown count and the new message of a grouped alert saved again', async () => {
      await storage.saveAnomalyEvent(event({ message: 'cluster_state fail on n0' }), CONN);
      await storage.saveAnomalyEvent(
        event({ message: 'on 2 of 6 nodes', clusterWide: true, affectedConnections: 2, scopeConnections: 6 }),
        CONN,
      );
      await storage.saveAnomalyEvents(
        [event({ message: 'on 3 of 6 nodes', clusterWide: true, affectedConnections: 3, scopeConnections: 6 })],
        CONN,
      );
      await storage.saveAnomalyEvent(
        event({ message: 'on 4 of 7 nodes', clusterWide: true, affectedConnections: 4, scopeConnections: 7 }),
        CONN,
      );
      await storage.saveAnomalyEvent(event({ message: 'on 4 of 7 nodes' }), CONN);

      const rows = await storage.getAnomalyEvents({ connectionId: CONN });

      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual(
        expect.objectContaining({
          message: 'on 4 of 7 nodes',
          clusterWide: true,
          affectedConnections: 4,
          scopeConnections: 7,
        }),
      );
    });

    it('keeps correlation fields when saved again without them', async () => {
      await storage.saveAnomalyEvent(correlated, CONN);
      await storage.saveAnomalyEvent(event(), CONN);

      const rows = await storage.getAnomalyEvents({ connectionId: CONN });

      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual(preserved);
    });

    it('adds correlation fields when batch saved again with them', async () => {
      await storage.saveAnomalyEvents([event()], CONN);
      await storage.saveAnomalyEvents([correlated], CONN);

      const rows = await storage.getAnomalyEvents({ connectionId: CONN });

      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual(preserved);
    });

    it('keeps correlation fields when batch saved again without them', async () => {
      await storage.saveAnomalyEvents([correlated], CONN);
      await storage.saveAnomalyEvents([event()], CONN);

      const rows = await storage.getAnomalyEvents({ connectionId: CONN });

      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual(preserved);
    });

    it('keeps an event resolved when a stale copy is saved again', async () => {
      await storage.saveAnomalyEvent(event(), CONN);
      await storage.resolveOpenAnomaly(ID, 1_700_000_060_000);

      await storage.saveAnomalyEvent(correlated, CONN);

      const [row] = await storage.getAnomalyEvents({ connectionId: CONN });
      expect(row).toEqual(
        expect.objectContaining({
          resolved: true,
          resolvedAt: 1_700_000_060_000,
          durationMs: 60_000,
          correlationId: CORRELATION_ID,
        }),
      );
    });

    it('keeps an event resolved when a stale copy is batch saved again', async () => {
      await storage.saveAnomalyEvent(event(), CONN);
      await storage.resolveOpenAnomaly(ID, 1_700_000_060_000);

      await storage.saveAnomalyEvents([correlated], CONN);

      const [row] = await storage.getAnomalyEvents({ connectionId: CONN });
      expect(row).toEqual(
        expect.objectContaining({ resolved: true, resolvedAt: 1_700_000_060_000 }),
      );
    });

    it('still records a resolution arriving through a save', async () => {
      await storage.saveAnomalyEvent(event(), CONN);

      await storage.saveAnomalyEvent(
        event({ resolved: true, resolvedAt: 1_700_000_060_000, durationMs: 60_000 }),
        CONN,
      );

      const [row] = await storage.getAnomalyEvents({ connectionId: CONN });
      expect(row).toEqual(
        expect.objectContaining({ resolved: true, resolvedAt: 1_700_000_060_000 }),
      );
    });
  },
);
