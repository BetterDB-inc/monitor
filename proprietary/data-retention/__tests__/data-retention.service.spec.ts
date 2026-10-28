import { Test, TestingModule } from '@nestjs/testing';
import { DataRetentionService } from '../data-retention.service';
import { LicenseService } from '@proprietary/licenses/license.service';
import { Tier } from '@proprietary/licenses/types';
import { TIER_RETENTION_DAYS, clientRollupBucketStart } from '@betterdb/shared';
import { RetentionPolicyService } from '@app/retention/retention-policy.service';
import { StoragePort } from '@app/common/interfaces/storage-port.interface';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const NOW = 1_700_000_000_000;

describe('DataRetentionService', () => {
  let service: DataRetentionService;
  let storage: jest.Mocked<StoragePort>;
  let licenseService: jest.Mocked<LicenseService>;
  let originalCloudMode: string | undefined;

  beforeEach(async () => {
    originalCloudMode = process.env.CLOUD_MODE;
    process.env.CLOUD_MODE = 'true';

    storage = {
      pruneOldSlowLogEntries: jest.fn().mockResolvedValue(1),
      pruneOldCommandLogEntries: jest.fn().mockResolvedValue(2),
      pruneOldClientSnapshots: jest.fn().mockResolvedValue(3),
      pruneOldClientAnalyticsRollups: jest.fn().mockResolvedValue(22),
      pruneOldAnomalyEvents: jest.fn().mockResolvedValue(4),
      pruneOldCorrelatedGroups: jest.fn().mockResolvedValue(5),
      pruneOldIncidentBoundaries: jest.fn().mockResolvedValue(0),
      pruneOldKeyPatternSnapshots: jest.fn().mockResolvedValue(6),
      pruneOldHotKeys: jest.fn().mockResolvedValue(21),
      pruneOldEntries: jest.fn().mockResolvedValue(7),
      pruneOldDeliveries: jest.fn().mockResolvedValue(8),
      pruneOldLatencySnapshots: jest.fn().mockResolvedValue(9),
      pruneOldLatencyHistograms: jest.fn().mockResolvedValue(10),
      pruneOldMemorySnapshots: jest.fn().mockResolvedValue(11),
      pruneOldCaptureSessions: jest.fn().mockResolvedValue(12),
      pruneOldCaptureChunks: jest.fn().mockResolvedValue(13),
      pruneOldCaptureTriggers: jest.fn().mockResolvedValue(14),
      pruneOldScheduledCaptures: jest.fn().mockResolvedValue(15),
      pruneOldAiCacheSamples: jest.fn().mockResolvedValue(16),
      pruneOldOtelSpans: jest.fn().mockResolvedValue(17),
      pruneOldCommandStatsSamples: jest.fn().mockResolvedValue(18),
      pruneOldLatencyStatsSamples: jest.fn().mockResolvedValue(19),
      pruneOldReplicationDivergenceWindows: jest.fn().mockResolvedValue(24),
      pruneOldVectorIndexSnapshots: jest.fn().mockResolvedValue(20),
      pruneOldKvCacheFootprintSnapshots: jest.fn().mockResolvedValue(22),
      pruneOldKvCacheEngineSamples: jest.fn().mockResolvedValue(23),
    } as any;

    licenseService = {
      getLicenseTier: jest.fn().mockReturnValue(Tier.community),
    } as any;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DataRetentionService,
        { provide: 'STORAGE_CLIENT', useValue: storage },
        { provide: LicenseService, useValue: licenseService },
        {
          provide: RetentionPolicyService,
          useValue: {
            getRetentionDays: jest.fn(() => TIER_RETENTION_DAYS[licenseService.getLicenseTier()]),
            getSampleRetentionMs: jest.fn(() => 7 * MS_PER_DAY),
          },
        },
      ],
    }).compile();

    service = module.get<DataRetentionService>(DataRetentionService);

    jest.spyOn(Date, 'now').mockReturnValue(NOW);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalCloudMode === undefined) {
      delete process.env.CLOUD_MODE;
    } else {
      process.env.CLOUD_MODE = originalCloudMode;
    }
  });

  // Repository-backed store: attached after the storage mock is built so the
  // prune-method lists below stay limited to the pruneOld* mocks.
  const maintenanceWindows = { prune: jest.fn() };
  beforeEach(() => {
    maintenanceWindows.prune.mockReset().mockResolvedValue(25);
    (storage as unknown as Record<string, unknown>).getMaintenanceWindowRepository = () => maintenanceWindows;
  });

  const allPruneMethods = [
    'pruneOldSlowLogEntries',
    'pruneOldCommandLogEntries',
    'pruneOldClientSnapshots',
    'pruneOldClientAnalyticsRollups',
    'pruneOldAnomalyEvents',
    'pruneOldCorrelatedGroups',
    'pruneOldIncidentBoundaries',
    'pruneOldKeyPatternSnapshots',
    'pruneOldHotKeys',
    'pruneOldEntries',
    'pruneOldDeliveries',
    'pruneOldLatencySnapshots',
    'pruneOldLatencyHistograms',
    'pruneOldMemorySnapshots',
    'pruneOldCaptureSessions',
    'pruneOldCaptureChunks',
    'pruneOldCaptureTriggers',
    'pruneOldScheduledCaptures',
    'pruneOldAiCacheSamples',
    'pruneOldOtelSpans',
    'pruneOldKvCacheFootprintSnapshots',
  ] as const;

  // Rollups compare bucket_start, so they get the cutoff aligned down to its
  // bucket (the straddling bucket survives with its raw rows). ACL audit rows
  // store captured_at in seconds, so they get the cutoff in seconds. Every
  // other store gets the cutoff itself.
  const exactCutoffPruneMethods = allPruneMethods.filter(
    (m) => m !== 'pruneOldClientAnalyticsRollups' && m !== 'pruneOldEntries',
  );
  const expectAclCutoffInSeconds = (cutoff: number) => {
    expect(storage.pruneOldEntries).toHaveBeenCalledTimes(1);
    expect(storage.pruneOldEntries).toHaveBeenCalledWith(Math.floor(cutoff / 1000));
  };
  const expectRollupCutoff = (cutoff: number) => {
    expect(clientRollupBucketStart(cutoff)).toBeLessThan(cutoff);
    expect(storage.pruneOldClientAnalyticsRollups).toHaveBeenCalledTimes(1);
    expect(storage.pruneOldClientAnalyticsRollups).toHaveBeenCalledWith(clientRollupBucketStart(cutoff));
  };

  // The high-volume sample stores are swept at the tighter cloud sample cap,
  // not the tier window.
  const samplePruneMethods = [
    'pruneOldCommandStatsSamples',
    'pruneOldLatencyStatsSamples',
    'pruneOldVectorIndexSnapshots',
    'pruneOldKvCacheEngineSamples',
    'pruneOldReplicationDivergenceWindows',
  ] as const;

  it('community tier uses 7-day cutoff and calls all prune methods', async () => {
    licenseService.getLicenseTier.mockReturnValue(Tier.community);
    const expectedCutoff = NOW - 7 * MS_PER_DAY;

    await service.runRetention();

    for (const method of exactCutoffPruneMethods) {
      expect(storage[method]).toHaveBeenCalledTimes(1);
      expect(storage[method]).toHaveBeenCalledWith(expectedCutoff);
    }
    expectRollupCutoff(expectedCutoff);
    expectAclCutoffInSeconds(expectedCutoff);
    for (const method of samplePruneMethods) {
      expect(storage[method]).toHaveBeenCalledTimes(1);
      expect(storage[method]).toHaveBeenCalledWith(NOW - 7 * MS_PER_DAY);
    }
  });

  it('pro tier uses 90-day cutoff, sample stores stay at the 7-day cap', async () => {
    licenseService.getLicenseTier.mockReturnValue(Tier.pro);
    const expectedCutoff = NOW - 90 * MS_PER_DAY;

    await service.runRetention();

    for (const method of exactCutoffPruneMethods) {
      expect(storage[method]).toHaveBeenCalledWith(expectedCutoff);
    }
    expectRollupCutoff(expectedCutoff);
    expectAclCutoffInSeconds(expectedCutoff);
    for (const method of samplePruneMethods) {
      expect(storage[method]).toHaveBeenCalledWith(NOW - 7 * MS_PER_DAY);
    }
  });

  it('enterprise tier uses 365-day cutoff, sample stores stay at the 7-day cap', async () => {
    licenseService.getLicenseTier.mockReturnValue(Tier.enterprise);
    const expectedCutoff = NOW - 365 * MS_PER_DAY;

    await service.runRetention();

    for (const method of exactCutoffPruneMethods) {
      expect(storage[method]).toHaveBeenCalledWith(expectedCutoff);
    }
    expectRollupCutoff(expectedCutoff);
    expectAclCutoffInSeconds(expectedCutoff);
    for (const method of samplePruneMethods) {
      expect(storage[method]).toHaveBeenCalledWith(NOW - 7 * MS_PER_DAY);
    }
  });

  it('continues pruning other tables when one throws', async () => {
    storage.pruneOldCommandLogEntries.mockRejectedValue(new Error('db error'));

    await service.runRetention();

    // The failing method was still called
    expect(storage.pruneOldCommandLogEntries).toHaveBeenCalledTimes(1);

    // All other methods were called despite the failure
    for (const method of allPruneMethods) {
      expect(storage[method]).toHaveBeenCalledTimes(1);
    }
  });

  // The null guard in runRetention is the only thing between a missing policy
  // window and cutoff = Date.now() (which prunes every row). Exercise it so a
  // later refactor that drops or inverts it can't pass green.
  it('skips the sweep and logs an error when the policy window is null', async () => {
    const policy = (service as any).retentionPolicy;
    (policy.getRetentionDays as jest.Mock).mockReturnValue(null);
    const errorSpy = jest
      .spyOn((service as any).logger, 'error')
      .mockImplementation(() => {});

    await service.runRetention();

    expect(errorSpy).toHaveBeenCalledTimes(1);
    for (const method of [...allPruneMethods, ...samplePruneMethods]) {
      expect(storage[method]).not.toHaveBeenCalled();
    }
  });

  it('skips the sweep when only the sample window is null', async () => {
    const policy = (service as any).retentionPolicy;
    (policy.getSampleRetentionMs as jest.Mock).mockReturnValue(null);
    const errorSpy = jest
      .spyOn((service as any).logger, 'error')
      .mockImplementation(() => {});

    await service.runRetention();

    expect(errorSpy).toHaveBeenCalledTimes(1);
    for (const method of [...allPruneMethods, ...samplePruneMethods]) {
      expect(storage[method]).not.toHaveBeenCalled();
    }
  });

  describe('handleRetentionCron', () => {
    it('delegates to runRetention when CLOUD_MODE is true', async () => {
      const spy = jest.spyOn(service, 'runRetention').mockResolvedValue();

      await service.handleRetentionCron();

      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('skips runRetention when CLOUD_MODE is not true', async () => {
      process.env.CLOUD_MODE = 'false';
      const spy = jest.spyOn(service, 'runRetention');

      await service.handleRetentionCron();

      expect(spy).not.toHaveBeenCalled();
    });
  });

  it('skips all prune methods when CLOUD_MODE is not true', async () => {
    process.env.CLOUD_MODE = 'false';

    await service.runRetention();

    for (const method of allPruneMethods) {
      expect(storage[method]).not.toHaveBeenCalled();
    }
  });

  it('prunes ended maintenance windows at the tier cutoff', async () => {
    licenseService.getLicenseTier.mockReturnValue(Tier.enterprise);

    await service.runRetention();

    expect(maintenanceWindows.prune).toHaveBeenCalledTimes(1);
    expect(maintenanceWindows.prune).toHaveBeenCalledWith(NOW - 365 * MS_PER_DAY);
  });
});
