/* eslint-disable @typescript-eslint/no-explicit-any */
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import {
  API_METRIC_TYPES,
  DETECTOR_DEFAULTS,
  MetricType,
  resolveDetectorConfig,
  sanitizeStoredOverride,
  toApiDetectorConfig,
  toSpikeDetectorConfig,
  DetectorConfigMap,
} from '../anomaly/anomaly.types';
import { SqliteAdapter } from '../storage/adapters/sqlite.adapter';
import { SpikeDetector } from '@proprietary/anomaly-detection/spike-detector';
import { MetricBuffer } from '@proprietary/anomaly-detection/metric-buffer';
import {
  AnomalySeverity,
  MetricType as SpikeMetricType,
} from '@proprietary/anomaly-detection/types';
import { Feature, LicenseGuard } from '@proprietary/licenses';
import { UpdateAnomalyDetectorsDto } from './dto/update-anomaly-detectors.dto';
import { PrometheusService } from '../prometheus/prometheus.service';
import { SettingsController } from './settings.controller';
import { SettingsService } from './settings.service';

describe('Settings anomaly detector thresholds', () => {
  let controller: SettingsController;
  let settingsService: {
    getDetectorConfig: jest.Mock;
    updateDetectorConfig: jest.Mock;
    resetDetectorConfig: jest.Mock;
    clearDetectorOverride: jest.Mock;
  };
  let prometheusService: { incrementDetectorConfigUpdates: jest.Mock };

  beforeEach(async () => {
    settingsService = {
      getDetectorConfig: jest.fn().mockResolvedValue({}),
      updateDetectorConfig: jest
        .fn()
        .mockImplementation(async (map) => ({ config: map, changed: true })),
      resetDetectorConfig: jest.fn().mockResolvedValue({ changed: true }),
      clearDetectorOverride: jest.fn().mockResolvedValue({ config: {}, changed: true }),
    };
    prometheusService = { incrementDetectorConfigUpdates: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [SettingsController],
      providers: [
        { provide: SettingsService, useValue: settingsService },
        { provide: PrometheusService, useValue: prometheusService },
      ],
    })
      .overrideGuard(LicenseGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get(SettingsController);
  });

  describe('GET /settings/anomaly/detectors', () => {
    it('returns defaults when no overrides are stored', async () => {
      const result = await controller.getAnomalyDetectors();
      expect(result.overrides).toEqual({});
      for (const metric of API_METRIC_TYPES) {
        expect(result.resolved[metric]).toEqual(toApiDetectorConfig(DETECTOR_DEFAULTS[metric]));
      }
    });

    it('lists the noise floors for every metric, including cpu_utilization', async () => {
      settingsService.getDetectorConfig.mockResolvedValue({
        [MetricType.fragmentation_ratio]: { minAbsoluteChange: 0 },
      });
      const result = await controller.getAnomalyDetectors();
      for (const metric of API_METRIC_TYPES) {
        for (const view of [result.defaults[metric], result.resolved[metric]]) {
          expect(view).toHaveProperty('minAbsoluteChange');
          expect(view).toHaveProperty('minRelativeChange');
          expect(view).toHaveProperty('minStdDev');
        }
      }
      expect(result.defaults.cpu_utilization.minAbsoluteChange).toBe(10);
      expect(result.overrides.fragmentation_ratio).toEqual({ minAbsoluteChange: 0 });
      expect(result.resolved.fragmentation_ratio.minAbsoluteChange).toBe(0);
      expect(result.resolved.fragmentation_ratio.minStdDev).toBe(0.02);
    });

    it('GET response omits Infinity absolute fields, includes real ones', async () => {
      const result = await controller.getAnomalyDetectors();
      // connections has no absolute threshold — fields should be absent
      expect('warningAbsolute' in result.defaults.connections).toBe(false);
      expect('criticalAbsolute' in result.defaults.connections).toBe(false);
      // acl_denied has real absolute thresholds — fields should be present
      expect(result.defaults.acl_denied.warningAbsolute).toBe(10);
      expect(result.defaults.acl_denied.criticalAbsolute).toBe(50);
    });

    it('merges stored overrides with defaults per field', async () => {
      settingsService.getDetectorConfig.mockResolvedValue({
        [MetricType.connections]: { warningZScore: 2.5 },
      });
      const result = await controller.getAnomalyDetectors();
      expect(result.resolved.connections.warningZScore).toBe(2.5);
      expect(result.resolved.connections.criticalZScore).toBe(
        DETECTOR_DEFAULTS[MetricType.connections].criticalZScore,
      );
      expect(result.resolved.memory_used).toEqual(
        toApiDetectorConfig(DETECTOR_DEFAULTS[MetricType.memory_used]),
      );
    });

    it('sanitizes stored overrides that leak Infinity absolute values (round-trip safety)', async () => {
      settingsService.getDetectorConfig.mockResolvedValue({
        [MetricType.connections]: {
          warningZScore: 2.5,
          warningAbsolute: Number.POSITIVE_INFINITY,
        },
      });

      const result = await controller.getAnomalyDetectors();

      expect(result.overrides.connections).toEqual({ warningZScore: 2.5, warningAbsolute: 0 });
      expect(result.overrides.connections?.warningAbsolute).toBe(0);
      expect(JSON.stringify(result)).not.toContain(':null');
    });
  });

  describe('PATCH /settings/anomaly/detectors', () => {
    const validationPipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true });

    it('persists partial updates via SettingsService', async () => {
      const merged = { [MetricType.connections]: { warningZScore: 2.5, consecutiveRequired: 5 } };
      settingsService.updateDetectorConfig.mockResolvedValue({ config: merged, changed: true });

      const result = await controller.patchAnomalyDetectors({
        connections: { warningZScore: 2.5, consecutiveRequired: 5 },
      });

      expect(result).toEqual({ message: 'Detector config updated', config: merged });
      expect(settingsService.updateDetectorConfig).toHaveBeenCalledWith({
        connections: { warningZScore: 2.5, consecutiveRequired: 5 },
      });
      expect(prometheusService.incrementDetectorConfigUpdates).toHaveBeenCalled();
    });

    it('rejects invalid warningZScore', async () => {
      await expect(
        validationPipe.transform(
          { connections: { warningZScore: -1 } },
          { type: 'body', metatype: UpdateAnomalyDetectorsDto },
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects unknown metric keys', async () => {
      await expect(
        validationPipe.transform(
          { fake_metric: { warningZScore: 2.5 } },
          { type: 'body', metatype: UpdateAnomalyDetectorsDto },
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects warningZScore greater than or equal to criticalZScore', async () => {
      await expect(
        validationPipe.transform(
          { connections: { warningZScore: 5, criticalZScore: 2 } },
          { type: 'body', metatype: UpdateAnomalyDetectorsDto },
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects partial PATCH that inverts Z-scores against stored config', async () => {
      settingsService.updateDetectorConfig.mockRejectedValue(
        new BadRequestException(
          'connections: warningZScore (9.5) must be less than criticalZScore (3.0)',
        ),
      );
      await expect(
        controller.patchAnomalyDetectors({ connections: { warningZScore: 9.5 } }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('passes the noise floors through to SettingsService', async () => {
      await controller.patchAnomalyDetectors({
        fragmentation_ratio: { minAbsoluteChange: 0, minRelativeChange: 0, minStdDev: 0 },
        cpu_utilization: { minAbsoluteChange: 20 },
      });
      expect(settingsService.updateDetectorConfig).toHaveBeenCalledWith({
        fragmentation_ratio: { minAbsoluteChange: 0, minRelativeChange: 0, minStdDev: 0 },
        cpu_utilization: { minAbsoluteChange: 20 },
      });
    });

    it('accepts the noise floors, including 0, for every metric', async () => {
      await expect(
        validationPipe.transform(
          {
            fragmentation_ratio: { minAbsoluteChange: 0, minRelativeChange: 0, minStdDev: 0 },
            cpu_utilization: { minAbsoluteChange: 10, minStdDev: 1, minRelativeChange: 0.5 },
          },
          { type: 'body', metatype: UpdateAnomalyDetectorsDto },
        ),
      ).resolves.toBeDefined();
    });

    it.each(['minAbsoluteChange', 'minRelativeChange', 'minStdDev'])(
      'rejects a negative %s',
      async (field) => {
        await expect(
          validationPipe.transform(
            { connections: { [field]: -1 } },
            { type: 'body', metatype: UpdateAnomalyDetectorsDto },
          ),
        ).rejects.toBeInstanceOf(BadRequestException);
      },
    );

    it.each(['minAbsoluteChange', 'minRelativeChange', 'minStdDev'])(
      'rejects a null %s',
      async (field) => {
        await expect(
          validationPipe.transform(
            { connections: { [field]: null } },
            { type: 'body', metatype: UpdateAnomalyDetectorsDto },
          ),
        ).rejects.toBeInstanceOf(BadRequestException);
      },
    );

    it('rejects a minRelativeChange above 10', async () => {
      await expect(
        validationPipe.transform(
          { connections: { minRelativeChange: 11 } },
          { type: 'body', metatype: UpdateAnomalyDetectorsDto },
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects warningAbsolute >= criticalAbsolute in same payload', async () => {
      await expect(
        validationPipe.transform(
          { acl_denied: { warningAbsolute: 100, criticalAbsolute: 10 } },
          { type: 'body', metatype: UpdateAnomalyDetectorsDto },
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('POST /settings/anomaly/detectors/reset', () => {
    it('delegates to SettingsService.resetDetectorConfig', async () => {
      const result = await controller.resetAnomalyDetectors();

      expect(result).toEqual({ message: 'Detector config reset to defaults' });
      expect(settingsService.resetDetectorConfig).toHaveBeenCalledTimes(1);
    });

    it('counts a reset as a detector config update', async () => {
      await controller.resetAnomalyDetectors();

      expect(prometheusService.incrementDetectorConfigUpdates).toHaveBeenCalledTimes(1);
    });
  });

  describe('DELETE /settings/anomaly/detectors/:metric', () => {
    it('rejects an unknown metric', async () => {
      await expect(controller.deleteAnomalyDetector('nope')).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(settingsService.clearDetectorOverride).not.toHaveBeenCalled();
    });

    it('delegates to SettingsService.clearDetectorOverride', async () => {
      settingsService.clearDetectorOverride.mockResolvedValue({
        config: { memory_used: { criticalZScore: 4 } },
        changed: true,
      });
      const result = await controller.deleteAnomalyDetector('connections');
      expect(settingsService.clearDetectorOverride).toHaveBeenCalledWith(MetricType.connections);
      expect(result.config).toEqual({ memory_used: { criticalZScore: 4 } });
    });
  });

  describe('license gating', () => {
    it.each([
      'getAnomalyDetectors',
      'patchAnomalyDetectors',
      'deleteAnomalyDetector',
      'resetAnomalyDetectors',
    ] as const)('%s requires Feature.ANOMALY_DETECTION', (method) => {
      const handler = SettingsController.prototype[method];
      expect(Reflect.getMetadata('requiredFeature', handler)).toBe(Feature.ANOMALY_DETECTION);
      expect(Reflect.getMetadata('__guards__', handler)).toContain(LicenseGuard);
    });

    it('leaves general settings endpoints ungated', () => {
      expect(
        Reflect.getMetadata('requiredFeature', SettingsController.prototype.updateSettings),
      ).toBeUndefined();
    });
  });

  describe('SettingsService.updateDetectorConfig', () => {
    const makeService = (stored: Record<string, any>) => {
      let settings = {
        id: 1,
        auditPollIntervalMs: 60000,
        clientAnalyticsPollIntervalMs: 60000,
        anomalyPollIntervalMs: 1000,
        anomalyCacheTtlMs: 3600000,
        anomalyPrometheusIntervalMs: 30000,
        metricForecastingEnabled: true,
        metricForecastingDefaultRollingWindowMs: 21600000,
        metricForecastingDefaultAlertThresholdMs: 7200000,
        inferenceSlaConfig: {},
        anomalyDetectorConfig: stored,
        localRetentionDays: null,
        createdAt: 1,
        updatedAt: 1,
      };

      // Stateful, and yields between read and write like a real database
      // round-trip, so interleaved callers can actually race.
      const storageClient = {
        getSettings: jest.fn().mockImplementation(async () => {
          await new Promise((resolve) => setImmediate(resolve));
          return settings;
        }),
        updateSettings: jest.fn().mockImplementation(async (updates: any) => {
          await new Promise((resolve) => setImmediate(resolve));
          settings = { ...settings, ...updates };
          return settings;
        }),
        saveSettings: jest.fn().mockImplementation(async (next: any) => {
          settings = { ...next };
          return settings;
        }),
      };
      const configService = {
        get: jest.fn((_key: string, defaultValue: string) => defaultValue),
      };

      const svc = new SettingsService(storageClient as any, configService as any);
      svc['cachedSettings'] = settings;
      return { svc, storageClient };
    };

    it('merges at field level within a metric', async () => {
      const { svc } = makeService({
        connections: { warningZScore: 2.5, consecutiveRequired: 5 },
      });

      const { config: result } = await svc.updateDetectorConfig({
        connections: { warningZScore: 2.8 },
      });

      expect(result.connections).toEqual({
        warningZScore: 2.8,
        consecutiveRequired: 5,
      });
    });

    it('rejects a partial PATCH that inverts absolute thresholds against stored config', async () => {
      const { svc, storageClient } = makeService({
        acl_denied: { criticalAbsolute: 50 },
      });

      const patch = svc.updateDetectorConfig({
        acl_denied: { warningAbsolute: 100 },
      });

      await expect(patch).rejects.toBeInstanceOf(BadRequestException);
      await expect(patch).rejects.toThrow(/warningAbsolute \(100\).*criticalAbsolute \(50\)/);
      expect(storageClient.updateSettings).not.toHaveBeenCalled();
      expect(storageClient.saveSettings).not.toHaveBeenCalled();
    });

    it('PUT /settings rejects anomalyDetectorConfig', async () => {
      const { svc, storageClient } = makeService({});
      await expect(
        svc.updateSettings({
          anomalyDetectorConfig: { connections: { warningZScore: 9, criticalZScore: 1 } },
        } as any),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(storageClient.updateSettings).not.toHaveBeenCalled();
    });

    it('resetToDefaults keeps detector overrides', async () => {
      const { svc, storageClient } = makeService({ connections: { warningZScore: 2.7 } });
      const listener = jest.fn();
      svc.onDetectorConfigChange(listener);

      await svc.resetToDefaults();

      const saved = storageClient.saveSettings.mock.calls.at(-1)?.[0];
      expect(saved.anomalyDetectorConfig).toEqual({ connections: { warningZScore: 2.7 } });
      expect(listener).not.toHaveBeenCalled();
    });

    it('a general PUT does not overwrite a concurrent detector PATCH', async () => {
      const { svc, storageClient } = makeService({});
      // Mimic the SQL adapters' whole-row read-merge-write on a general update.
      storageClient.updateSettings.mockImplementation(async (updates: any) => {
        const snapshot = await storageClient.getSettings();
        await new Promise((resolve) => setImmediate(resolve));
        return storageClient.saveSettings({ ...snapshot, ...updates });
      });

      await Promise.all([
        svc.updateDetectorConfig({ connections: { warningZScore: 2.7 } }),
        svc.updateSettings({ anomalyPollIntervalMs: 2000 } as any),
      ]);

      const s = await storageClient.getSettings();
      expect(s.anomalyDetectorConfig).toEqual({ connections: { warningZScore: 2.7 } });
      expect(s.anomalyPollIntervalMs).toBe(2000);
    });

    it('0 disables an absolute threshold and GET omits it', async () => {
      const { svc } = makeService({});
      const { config: result } = await svc.updateDetectorConfig({
        acl_denied: { criticalAbsolute: 0 },
      });
      expect(result.acl_denied?.criticalAbsolute).toBe(Number.POSITIVE_INFINITY);
      expect(sanitizeStoredOverride(result.acl_denied!)).toEqual({ criticalAbsolute: 0 });
      expect(resolveDetectorConfig(MetricType.acl_denied, result).criticalAbsolute).toBe(
        Number.POSITIVE_INFINITY,
      );
    });

    it('clearDetectorOverride removes one metric, keeps the rest, and notifies', async () => {
      const { svc, storageClient } = makeService({
        connections: { warningZScore: 2.7 },
        memory_used: { criticalZScore: 4.0 },
      });
      const listener = jest.fn();
      svc.onDetectorConfigChange(listener);

      const result = await svc.clearDetectorOverride(MetricType.connections);

      expect(result).toEqual({ config: { memory_used: { criticalZScore: 4.0 } }, changed: true });
      expect((await storageClient.getSettings()).anomalyDetectorConfig).toEqual({
        memory_used: { criticalZScore: 4.0 },
      });
      expect(listener).toHaveBeenCalledWith({ memory_used: { criticalZScore: 4.0 } });
    });

    it('notifies listeners with the merged map on update and {} on reset', async () => {
      const { svc } = makeService({ connections: { consecutiveRequired: 5 } });
      const listener = jest.fn();
      svc.onDetectorConfigChange(listener);

      await svc.updateDetectorConfig({ connections: { warningZScore: 2.7 } });
      expect(listener).toHaveBeenLastCalledWith({
        connections: { consecutiveRequired: 5, warningZScore: 2.7 },
      });

      await svc.resetDetectorConfig();
      expect(listener).toHaveBeenLastCalledWith({});
      expect(listener).toHaveBeenCalledTimes(2);
    });

    it('stops notifying a listener after it unsubscribes', async () => {
      const { svc } = makeService({});
      const listener = jest.fn();
      const unsubscribe = svc.onDetectorConfigChange(listener);
      unsubscribe();

      await svc.updateDetectorConfig({ connections: { warningZScore: 2.7 } });

      expect(listener).not.toHaveBeenCalled();
    });

    it('does not fail the update when a listener throws', async () => {
      const { svc } = makeService({});
      const after = jest.fn();
      svc.onDetectorConfigChange(() => {
        throw new Error('boom');
      });
      svc.onDetectorConfigChange(after);

      await expect(
        svc.updateDetectorConfig({ connections: { warningZScore: 2.7 } }),
      ).resolves.toEqual({ config: { connections: { warningZScore: 2.7 } }, changed: true });
      expect(after).toHaveBeenCalledWith({ connections: { warningZScore: 2.7 } });
    });

    it('serializes concurrent updates so neither overwrites the other', async () => {
      const { svc, storageClient } = makeService({});

      await Promise.all([
        svc.updateDetectorConfig({ connections: { warningZScore: 2.7 } }),
        svc.updateDetectorConfig({ memory_used: { criticalZScore: 4.0 } }),
      ]);

      const persisted = (await storageClient.getSettings()).anomalyDetectorConfig;
      expect(persisted).toEqual({
        connections: { warningZScore: 2.7 },
        memory_used: { criticalZScore: 4.0 },
      });
    });

    it('keeps processing updates after one is rejected', async () => {
      const { svc } = makeService({});

      const bad = svc.updateDetectorConfig({ connections: { warningZScore: 9.5 } });
      const good = svc.updateDetectorConfig({ memory_used: { criticalZScore: 4.0 } });

      await expect(bad).rejects.toBeInstanceOf(BadRequestException);
      await expect(good).resolves.toEqual({
        config: { memory_used: { criticalZScore: 4.0 } },
        changed: true,
      });
    });
  });

  describe('disabled absolute threshold on real SQLite storage', () => {
    let storage: SqliteAdapter;
    let svc: SettingsService;
    let realController: SettingsController;

    beforeEach(async () => {
      storage = new SqliteAdapter({ filepath: ':memory:' });
      await storage.initialize();
      const now = Date.now();
      await storage.saveSettings({
        id: 1,
        auditPollIntervalMs: 60000,
        clientAnalyticsPollIntervalMs: 60000,
        anomalyPollIntervalMs: 1000,
        anomalyCacheTtlMs: 3600000,
        anomalyPrometheusIntervalMs: 30000,
        metricForecastingEnabled: true,
        metricForecastingDefaultRollingWindowMs: 21600000,
        metricForecastingDefaultAlertThresholdMs: 7200000,
        inferenceSlaConfig: {},
        anomalyDetectorConfig: {},
        localRetentionDays: null,
        createdAt: now,
        updatedAt: now,
      });
      const configService = {
        get: jest.fn((_key: string, defaultValue: string) => defaultValue),
      };
      svc = new SettingsService(storage as any, configService as any);
      svc['cachedSettings'] = await storage.getSettings();
      realController = new SettingsController(svc, prometheusService as any);
    });

    afterEach(async () => {
      await storage.close();
    });

    it('PATCH criticalAbsolute: 0 keeps Infinity end to end (no null)', async () => {
      let captured: DetectorConfigMap | undefined;
      svc.onDetectorConfigChange((c) => {
        captured = c;
      });

      await svc.updateDetectorConfig({ acl_denied: { criticalAbsolute: 0 } });

      expect(captured?.acl_denied?.criticalAbsolute).toBe(Number.POSITIVE_INFINITY);
      expect((await svc.getDetectorConfig()).acl_denied?.criticalAbsolute).toBe(
        Number.POSITIVE_INFINITY,
      );

      const response = await realController.getAnomalyDetectors();
      expect(response.resolved.acl_denied).not.toHaveProperty('criticalAbsolute');
      expect(response.overrides.acl_denied?.criticalAbsolute).toBe(0);
      expect(JSON.stringify(response)).not.toContain('null');

      // A live detector built from the listener config must not fire CRITICAL
      // on small values (null would have meant `value >= 0`).
      const resolved = resolveDetectorConfig(MetricType.acl_denied, captured ?? {});
      const detector = new SpikeDetector(
        SpikeMetricType.ACL_DENIED,
        toSpikeDetectorConfig(resolved),
      );
      const buffer = new MetricBuffer(SpikeMetricType.ACL_DENIED, 300, 5);
      let ts = 1_000_000;
      for (let i = 0; i < 10; i++) buffer.addSample(1, (ts += 1000));
      for (let i = 0; i < resolved.consecutiveRequired + 3; i++) {
        const event = detector.detect(buffer, 1, (ts += 1000));
        expect(event?.severity).not.toBe(AnomalySeverity.CRITICAL);
      }
    });

    it('a follow-up warningAbsolute PATCH succeeds with critical disabled', async () => {
      await svc.updateDetectorConfig({ acl_denied: { criticalAbsolute: 0 } });
      const { config: result } = await svc.updateDetectorConfig({
        acl_denied: { warningAbsolute: 100 },
      });
      expect(result.acl_denied?.warningAbsolute).toBe(100);
      expect(result.acl_denied?.criticalAbsolute).toBe(Number.POSITIVE_INFINITY);
    });

    it('a disabled override round-trips through GET → PATCH unchanged', async () => {
      await realController.patchAnomalyDetectors({ acl_denied: { criticalAbsolute: 0 } });

      const first = await realController.getAnomalyDetectors();
      expect(first.overrides.acl_denied?.criticalAbsolute).toBe(0);
      expect(first.resolved.acl_denied).not.toHaveProperty('criticalAbsolute');
      expect(first.defaults.acl_denied.criticalAbsolute).toBe(50);
      expect(JSON.stringify(first)).not.toContain('null');

      // Send GET's overrides back as-is: accepted as a no-op, and GET is unchanged.
      await expect(realController.patchAnomalyDetectors(first.overrides)).resolves.toMatchObject({
        message: 'No changes',
      });
      expect(await realController.getAnomalyDetectors()).toEqual(first);
    });
  });

  describe('resolveDetectorConfig', () => {
    it('field-level merge matches service expectations', () => {
      const existing = { connections: { warningZScore: 2.5, consecutiveRequired: 5 } };
      const merged = {
        connections: { ...existing.connections, warningZScore: 2.8 },
      };
      expect(resolveDetectorConfig(MetricType.connections, merged).warningZScore).toBe(2.8);
      expect(resolveDetectorConfig(MetricType.connections, merged).consecutiveRequired).toBe(5);
    });
  });

  describe('null handling', () => {
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true });
    const validate = (body: unknown) =>
      pipe.transform(body, { type: 'body', metatype: UpdateAnomalyDetectorsDto });

    it.each([
      ['warningZScore'],
      ['criticalZScore'],
      ['warningAbsolute'],
      ['criticalAbsolute'],
      ['consecutiveRequired'],
      ['cooldownMs'],
    ])('rejects explicit null for field %s with 400', async (field) => {
      await expect(validate({ connections: { [field]: null } })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('rejects the reviewer payload (multiple null fields) with 400', async () => {
      await expect(
        validate({
          connections: { warningZScore: null, cooldownMs: null, consecutiveRequired: null },
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects a null metric object with 400 (not 500)', async () => {
      await expect(validate({ connections: null })).rejects.toBeInstanceOf(BadRequestException);
    });

    it('still accepts omitted fields and 0-to-disable', async () => {
      await expect(validate({ connections: { warningZScore: 2.5 } })).resolves.toBeDefined();
      await expect(validate({ acl_denied: { criticalAbsolute: 0 } })).resolves.toBeDefined();
    });
  });

  describe('no-op updates', () => {
    const makeService = (stored: Record<string, any>) => {
      let settings: any = {
        id: 1,
        auditPollIntervalMs: 60000,
        clientAnalyticsPollIntervalMs: 60000,
        anomalyPollIntervalMs: 1000,
        anomalyCacheTtlMs: 3600000,
        anomalyPrometheusIntervalMs: 30000,
        metricForecastingEnabled: true,
        metricForecastingDefaultRollingWindowMs: 21600000,
        metricForecastingDefaultAlertThresholdMs: 7200000,
        inferenceSlaConfig: {},
        anomalyDetectorConfig: stored,
        localRetentionDays: null,
        createdAt: 1,
        updatedAt: 1,
      };
      const storageClient = {
        getSettings: jest.fn().mockImplementation(async () => settings),
        updateSettings: jest.fn().mockImplementation(async (updates: any) => {
          settings = { ...settings, ...updates };
          return settings;
        }),
        saveSettings: jest.fn().mockImplementation(async (next: any) => {
          settings = { ...next };
          return settings;
        }),
      };
      const configService = {
        get: jest.fn((_key: string, defaultValue: string) => defaultValue),
      };
      const svc = new SettingsService(storageClient as any, configService as any);
      svc['cachedSettings'] = settings;
      const counter = { incrementDetectorConfigUpdates: jest.fn() };
      const ctrl = new SettingsController(svc, counter as any);
      const listener = jest.fn();
      svc.onDetectorConfigChange(listener);
      return { svc, ctrl, storageClient, counter, listener };
    };

    const expectNothingHappened = (t: ReturnType<typeof makeService>) => {
      expect(t.storageClient.updateSettings).not.toHaveBeenCalled();
      expect(t.storageClient.saveSettings).not.toHaveBeenCalled();
      expect(t.listener).not.toHaveBeenCalled();
      expect(t.counter.incrementDetectorConfigUpdates).not.toHaveBeenCalled();
    };

    it('PATCH {} is a no-op', async () => {
      const t = makeService({ memory_used: { criticalZScore: 4 } });
      const res = await t.ctrl.patchAnomalyDetectors({});
      expect(res.message).toBe('No changes');
      expectNothingHappened(t);
    });

    it('PATCH {"connections":{}} is a no-op and stores no connections key', async () => {
      const t = makeService({});
      const res = await t.ctrl.patchAnomalyDetectors({ connections: {} });
      expect(res.message).toBe('No changes');
      expect(res.config).not.toHaveProperty('connections');
      expect(t.storageClient.getSettings).toBeDefined();
      expect((await t.storageClient.getSettings()).anomalyDetectorConfig).not.toHaveProperty(
        'connections',
      );
      expectNothingHappened(t);
    });

    it('PATCH with the value already stored is a no-op', async () => {
      const t = makeService({ connections: { warningZScore: 2.7 } });
      const res = await t.ctrl.patchAnomalyDetectors({ connections: { warningZScore: 2.7 } });
      expect(res.message).toBe('No changes');
      expectNothingHappened(t);
    });

    it('DELETE on a metric with no override is a no-op', async () => {
      const t = makeService({ memory_used: { criticalZScore: 4 } });
      const res = await t.ctrl.deleteAnomalyDetector('connections');
      expect(res.message).toBe('No override to clear for connections');
      expectNothingHappened(t);
    });

    it('reset with no overrides is a no-op', async () => {
      const t = makeService({});
      const res = await t.ctrl.resetAnomalyDetectors();
      expect(res.message).toBe('Detector config already at defaults');
      expectNothingHappened(t);
    });

    it('a real change still writes, notifies once and counts once', async () => {
      const t = makeService({});
      const res = await t.ctrl.patchAnomalyDetectors({ connections: { warningZScore: 2.7 } });
      expect(res.message).toBe('Detector config updated');
      expect(t.storageClient.updateSettings).toHaveBeenCalledTimes(1);
      expect(t.listener).toHaveBeenCalledTimes(1);
      expect(t.counter.incrementDetectorConfigUpdates).toHaveBeenCalledTimes(1);
    });
  });

  describe('multi-replica refresh', () => {
    it('propagates a change to another replica once, without double-notifying the writer', async () => {
      let settings: any = {
        id: 1,
        auditPollIntervalMs: 60000,
        clientAnalyticsPollIntervalMs: 60000,
        anomalyPollIntervalMs: 1000,
        anomalyCacheTtlMs: 3600000,
        anomalyPrometheusIntervalMs: 30000,
        metricForecastingEnabled: true,
        metricForecastingDefaultRollingWindowMs: 21600000,
        metricForecastingDefaultAlertThresholdMs: 7200000,
        inferenceSlaConfig: {},
        anomalyDetectorConfig: {},
        localRetentionDays: null,
        createdAt: 1,
        updatedAt: 1,
      };
      // One fake storage shared by both replicas.
      const storageClient = {
        getSettings: jest.fn().mockImplementation(async () => settings),
        updateSettings: jest.fn().mockImplementation(async (updates: any) => {
          settings = { ...settings, ...updates };
          return settings;
        }),
        saveSettings: jest.fn().mockImplementation(async (next: any) => {
          settings = { ...next };
          return settings;
        }),
      };
      const configService = {
        get: jest.fn((_key: string, defaultValue: string) => defaultValue),
      };
      const a = new SettingsService(storageClient as any, configService as any);
      const b = new SettingsService(storageClient as any, configService as any);
      a['cachedSettings'] = settings;
      b['cachedSettings'] = settings;
      const listenerA = jest.fn();
      const listenerB = jest.fn();
      a.onDetectorConfigChange(listenerA);
      b.onDetectorConfigChange(listenerB);

      await a.updateDetectorConfig({ connections: { warningZScore: 2.7 } });
      expect(listenerA).toHaveBeenCalledTimes(1);
      expect(listenerB).not.toHaveBeenCalled();

      await b['refreshCache']();
      expect(listenerB).toHaveBeenCalledTimes(1);
      expect(listenerB.mock.calls[0][0].connections.warningZScore).toBe(2.7);

      await b['refreshCache']();
      expect(listenerB).toHaveBeenCalledTimes(1);

      await a['refreshCache']();
      expect(listenerA).toHaveBeenCalledTimes(1);
    });
  });
});
