import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteAdapter } from '../sqlite.adapter';
import { MemoryAdapter } from '../memory.adapter';
import type {
  StoragePort,
  StoredAnomalyEvent,
} from '../../../common/interfaces/storage-port.interface';

const event = (id: string, overrides: Partial<StoredAnomalyEvent> = {}): StoredAnomalyEvent => ({
  id,
  timestamp: 1_700_000_000_000,
  metricType: 'ops_per_sec',
  anomalyType: 'spike',
  severity: 'warning',
  value: 400,
  baseline: 100,
  stdDev: 50,
  zScore: 6,
  threshold: 2,
  message: 'spike',
  resolved: false,
  ...overrides,
});

async function seedEpisode(store: StoragePort): Promise<void> {
  await store.saveAnomalyEvent(
    event('lead', {
      clusterWide: true,
      affectedConnections: 3,
      scopeConnections: 4,
      connectionId: 'c0',
    }),
    'c0',
  );
  await store.saveAnomalyEvent(event('m1', { fleetEpisodeId: 'lead', connectionId: 'c1' }), 'c1');
  await store.saveAnomalyEvent(
    event('m2', { fleetEpisodeId: 'lead', fleetJoinedLate: true, connectionId: 'c2' }),
    'c2',
  );
  await store.saveAnomalyEvent(event('solo', { connectionId: 'c3' }), 'c3');
}

const ids = (rows: StoredAnomalyEvent[]) => rows.map((r) => r.id).sort();

describe.each([
  ['memory', async () => new MemoryAdapter() as unknown as StoragePort, async () => undefined],
  [
    'sqlite',
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anomaly-fleet-'));
      const adapter = new SqliteAdapter({ filepath: path.join(dir, 'anomaly.db') });
      await adapter.initialize();
      return adapter as unknown as StoragePort;
    },
    async (store: StoragePort) => {
      await (store as unknown as SqliteAdapter).close();
    },
  ],
] as const)('%s adapter cluster-wide episode fields', (_name, open, close) => {
  let store: StoragePort;

  beforeEach(async () => {
    store = await open();
    await seedEpisode(store);
  });

  afterEach(async () => {
    await close(store as never);
  });

  it('round-trips the episode fields', async () => {
    const rows = await store.getAnomalyEvents({});
    const lead = rows.find((r) => r.id === 'lead')!;
    expect(lead.clusterWide).toBe(true);
    expect(lead.affectedConnections).toBe(3);
    expect(lead.scopeConnections).toBe(4);
    expect(lead.fleetEpisodeId).toBeUndefined();
    expect(rows.find((r) => r.id === 'm1')!.fleetEpisodeId).toBe('lead');
    expect(rows.find((r) => r.id === 'm1')!.fleetJoinedLate).toBeUndefined();
    expect(rows.find((r) => r.id === 'm2')!.fleetJoinedLate).toBe(true);
    expect(rows.find((r) => r.id === 'solo')!.clusterWide).toBeFalsy();
  });

  it('excludeFleetMembers drops members', async () => {
    expect(ids(await store.getAnomalyEvents({ excludeFleetMembers: true }))).toEqual(['lead', 'solo']);
  });

  it('fleetEpisodeId returns leader and members across connections', async () => {
    expect(ids(await store.getAnomalyEvents({ fleetEpisodeId: 'lead' }))).toEqual(['lead', 'm1', 'm2']);
  });
});

describe('SqliteAdapter fleet episode columns on an old database', () => {
  it('an old database gains the columns', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anomaly-fleet-old-'));
    const dbPath = path.join(dir, 'anomaly.db');
    try {
      const first = new SqliteAdapter({ filepath: dbPath });
      await first.initialize();
      await first.close();
      const db = new Database(dbPath);
      db.exec('DROP INDEX idx_anomaly_events_fleet_episode');
      for (const col of ['fleet_episode_id', 'cluster_wide', 'affected_connections', 'scope_connections', 'fleet_joined_late']) {
        db.exec(`ALTER TABLE anomaly_events DROP COLUMN ${col}`);
      }
      db.close();
      const again = new SqliteAdapter({ filepath: dbPath });
      await again.initialize();
      await again.saveAnomalyEvent(event('m1', { fleetEpisodeId: 'lead' }), 'c1');
      const rows = await again.getAnomalyEvents({ fleetEpisodeId: 'lead' });
      await again.close();
      expect(rows.map((r) => r.id)).toEqual(['m1']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
