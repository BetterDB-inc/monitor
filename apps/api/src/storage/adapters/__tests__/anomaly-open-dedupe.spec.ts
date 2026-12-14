import { randomUUID } from 'crypto';
import { adapters, type AdapterFactory } from './anomaly-storage-adapters';
import type {
  StoragePort,
  StoredAnomalyEvent,
} from '../../../common/interfaces/storage-port.interface';

describe.each<[string, AdapterFactory]>(adapters)(
  'anomaly event saved only while none is open (%s)',
  (_name, makeAdapter) => {
    let storage: StoragePort;
    let cleanup: () => Promise<void>;
    const CONN = 'conn-a';
    const KEY = 'placement-guard:action-1';

    const event = (overrides: Partial<StoredAnomalyEvent> = {}): StoredAnomalyEvent => ({
      id: randomUUID(),
      timestamp: 1_700_000_000_000,
      metricType: 'placement_rollback',
      anomalyType: 'spike',
      severity: 'warning',
      value: 0,
      baseline: 0,
      stdDev: 0,
      zScore: 0,
      threshold: 0,
      message: 'Stopping the slot move',
      dedupeKey: KEY,
      resolved: false,
      ...overrides,
    });

    beforeEach(async () => {
      ({ storage, cleanup } = await makeAdapter());
    });

    afterEach(async () => {
      await cleanup();
    });

    it('saves the first event of a dedupe key and refuses a second while it is open', async () => {
      expect(await storage.saveAnomalyEventIfNoneOpen(event(), CONN)).toBe(true);
      expect(await storage.saveAnomalyEventIfNoneOpen(event(), CONN)).toBe(false);

      expect(await storage.getAnomalyEvents({ connectionId: CONN })).toHaveLength(1);
    });

    it('saves one event when two are saved at once', async () => {
      const saved = await Promise.all([
        storage.saveAnomalyEventIfNoneOpen(event(), CONN),
        storage.saveAnomalyEventIfNoneOpen(event(), CONN),
      ]);

      expect(saved.filter(Boolean)).toHaveLength(1);
      expect(await storage.getAnomalyEvents({ connectionId: CONN })).toHaveLength(1);
    });

    it('saves a new event once the open one is resolved', async () => {
      const first = event();
      await storage.saveAnomalyEventIfNoneOpen(first, CONN);
      await storage.saveAnomalyEvent(
        { ...first, resolved: true, resolvedAt: 1_700_000_001_000 },
        CONN,
      );

      expect(await storage.saveAnomalyEventIfNoneOpen(event(), CONN)).toBe(true);
    });

    it('saves every event without a dedupe key, since a missing key matches none', async () => {
      expect(await storage.saveAnomalyEventIfNoneOpen(event({ dedupeKey: undefined }), CONN)).toBe(
        true,
      );
      expect(await storage.saveAnomalyEventIfNoneOpen(event({ dedupeKey: undefined }), CONN)).toBe(
        true,
      );

      expect(await storage.getAnomalyEvents({ connectionId: CONN })).toHaveLength(2);
    });

    it('does not let an open event of another connection hold back the save', async () => {
      await storage.saveAnomalyEventIfNoneOpen(event(), 'conn-b');

      expect(await storage.saveAnomalyEventIfNoneOpen(event(), CONN)).toBe(true);
    });
  },
);
