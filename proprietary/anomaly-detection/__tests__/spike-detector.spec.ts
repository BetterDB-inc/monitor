import { SpikeDetector } from '../spike-detector';
import { MetricBuffer } from '../metric-buffer';
import { MetricType, AnomalySeverity, AnomalyType } from '../types';
import {
  DETECTOR_DEFAULTS,
  MetricType as ApiMetricType,
  toSpikeDetectorConfig,
} from '@app/anomaly/anomaly.types';

/**
 * Helper: fill a buffer with `count` samples of `value` so it passes isReady().
 */
function fillBuffer(buffer: MetricBuffer, count: number, value: number): void {
  for (let i = 0; i < count; i++) {
    buffer.addSample(value, i * 1000);
  }
}

describe('SpikeDetector', () => {
  const MIN_SAMPLES = 5;

  describe('resetRun', () => {
    it('clears a consecutive run even while the mean sits above an absolute threshold', () => {
      const detector = new SpikeDetector(MetricType.CONNECTIONS, {
        warningZScore: 3,
        criticalZScore: 5,
        warningThreshold: 10,
        criticalThreshold: 1000,
        consecutiveRequired: 2,
        cooldownMs: 0,
      });
      const buffer = new MetricBuffer(MetricType.CONNECTIONS, 100, MIN_SAMPLES);
      fillBuffer(buffer, MIN_SAMPLES, 100);

      expect(detector.detect(buffer, 500, 1_000)).toBeNull();
      detector.resetRun();

      expect(detector.detect(buffer, 500, 2_000)).toBeNull();
    });

    it('restarts the consecutive run without alerting or evaluating a value', () => {
      const buffer = new MetricBuffer(MetricType.CONNECTIONS);
      for (let i = 0; i < 60; i++) buffer.addSample(100 + (i % 2), i);
      const twoInARow = new SpikeDetector(MetricType.CONNECTIONS, {
        warningZScore: 3,
        criticalZScore: 5,
        consecutiveRequired: 2,
        cooldownMs: 0,
      });
      const detect = jest.spyOn(twoInARow, 'detect');

      expect(twoInARow.detect(buffer, 500, 1_000)).toBeNull();
      detect.mockClear();
      twoInARow.resetRun();

      expect(detect).not.toHaveBeenCalled();
      expect(twoInARow.detect(buffer, 500, 2_000)).toBeNull();
      expect(twoInARow.detect(buffer, 500, 3_000)).not.toBeNull();
    });
  });

  describe('warmup guard', () => {
    it('returns null when buffer is not ready', () => {
      const buffer = new MetricBuffer(MetricType.CONNECTIONS, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(MetricType.CONNECTIONS);
      buffer.addSample(1, 100);
      expect(detector.detect(buffer, 100, 200)).toBeNull();
    });
  });

  describe('z-score spike detection', () => {
    it('detects a WARNING spike when z-score exceeds warningZScore', () => {
      const buffer = new MetricBuffer(MetricType.CONNECTIONS, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(MetricType.CONNECTIONS, {
        warningZScore: 2.0,
        criticalZScore: 3.0,
        consecutiveRequired: 1,
        cooldownMs: 0,
      });

      // Baseline: 30 samples of value 10
      fillBuffer(buffer, 30, 10);

      // Spike value well above mean (stdDev=0 for constant → need some variance)
      // Use varying data instead
      buffer.clear();
      for (let i = 0; i < 30; i++) buffer.addSample(10 + (i % 2), i * 1000);
      // mean ≈ 10.5, stdDev ≈ 0.5 → a value of 12 → z ≈ 3
      const result = detector.detect(buffer, 12, 50000);
      expect(result).not.toBeNull();
      expect(result!.severity).toBe(AnomalySeverity.CRITICAL);
      expect(result!.anomalyType).toBe(AnomalyType.SPIKE);
    });

    it('returns null for normal values', () => {
      const buffer = new MetricBuffer(MetricType.CONNECTIONS, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(MetricType.CONNECTIONS, {
        consecutiveRequired: 1,
        cooldownMs: 0,
      });
      for (let i = 0; i < 30; i++) buffer.addSample(10 + (i % 2), i * 1000);
      // value = 10.5 (the mean) → z ≈ 0
      expect(detector.detect(buffer, 10.5, 50000)).toBeNull();
    });
  });

  describe('drop detection', () => {
    it('ignores drops when detectDrops is false (default)', () => {
      const buffer = new MetricBuffer(MetricType.CONNECTIONS, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(MetricType.CONNECTIONS, {
        consecutiveRequired: 1,
        cooldownMs: 0,
      });
      for (let i = 0; i < 30; i++) buffer.addSample(100 + (i % 2), i * 1000);
      // A very low value → negative z-score
      expect(detector.detect(buffer, 0, 50000)).toBeNull();
    });

    it('detects drops when detectDrops is true', () => {
      const buffer = new MetricBuffer(MetricType.CONNECTIONS, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(MetricType.CONNECTIONS, {
        detectDrops: true,
        consecutiveRequired: 1,
        cooldownMs: 0,
      });
      for (let i = 0; i < 30; i++) buffer.addSample(100 + (i % 2), i * 1000);
      const result = detector.detect(buffer, 0, 50000);
      expect(result).not.toBeNull();
      expect(result!.anomalyType).toBe(AnomalyType.DROP);
    });
  });

  describe('absolute threshold detection', () => {
    it('fires WARNING when value exceeds warningThreshold', () => {
      const buffer = new MetricBuffer(MetricType.ACL_DENIED, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(MetricType.ACL_DENIED, {
        warningThreshold: 10,
        criticalThreshold: 50,
        consecutiveRequired: 1,
        cooldownMs: 0,
        // Set z-score thresholds very high so only absolute thresholds fire
        warningZScore: 999,
        criticalZScore: 999,
      });
      fillBuffer(buffer, 30, 5);
      const result = detector.detect(buffer, 15, 50000);
      expect(result).not.toBeNull();
      expect(result!.severity).toBe(AnomalySeverity.WARNING);
    });

    it('fires CRITICAL when value exceeds criticalThreshold', () => {
      const buffer = new MetricBuffer(MetricType.ACL_DENIED, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(MetricType.ACL_DENIED, {
        warningThreshold: 10,
        criticalThreshold: 50,
        consecutiveRequired: 1,
        cooldownMs: 0,
        warningZScore: 999,
        criticalZScore: 999,
      });
      fillBuffer(buffer, 30, 5);
      const result = detector.detect(buffer, 55, 50000);
      expect(result).not.toBeNull();
      expect(result!.severity).toBe(AnomalySeverity.CRITICAL);
    });

    it('labels an absolute-threshold hit with a zero z-score as a spike', () => {
      const buffer = new MetricBuffer(MetricType.ACL_DENIED, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(MetricType.ACL_DENIED, {
        warningThreshold: 10,
        criticalThreshold: 50,
        consecutiveRequired: 1,
        cooldownMs: 0,
      });
      fillBuffer(buffer, 30, 20);
      const result = detector.detect(buffer, 20, 50000);
      expect(result).not.toBeNull();
      expect(result!.zScore).toBe(0);
      expect(result!.anomalyType).toBe(AnomalyType.SPIKE);
      expect(result!.severity).toBe(AnomalySeverity.WARNING);
    });

    it('leaves a below-mean value alone unless the detector opts in', () => {
      const buffer = new MetricBuffer(MetricType.ACL_DENIED, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(MetricType.ACL_DENIED, {
        warningThreshold: 10,
        criticalThreshold: 50,
        consecutiveRequired: 1,
        cooldownMs: 0,
      });
      for (let i = 0; i < 30; i++) buffer.addSample(1000 + (i % 2) * 100, i * 1000);

      expect(detector.detect(buffer, 60, 50000)).toBeNull();
    });

    it('fires the absolute threshold when the value is above it but below the mean', () => {
      const buffer = new MetricBuffer(MetricType.ACL_DENIED, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(
        MetricType.ACL_DENIED,
        { warningThreshold: 10, criticalThreshold: 50, consecutiveRequired: 1, cooldownMs: 0 },
        { absoluteBelowMean: true },
      );
      for (let i = 0; i < 30; i++) buffer.addSample(1000 + (i % 2) * 100, i * 1000);
      const result = detector.detect(buffer, 60, 50000);
      expect(result).not.toBeNull();
      expect(result!.zScore).toBeLessThan(0);
      expect(result!.anomalyType).toBe(AnomalyType.SPIKE);
      expect(result!.severity).toBe(AnomalySeverity.CRITICAL);
      expect(result!.message).toBe(
        'CRITICAL: acl_denied above threshold. Value: 60/s, Threshold: 50/s ' +
          `(Baseline: 1.05K/s, Z-score: ${result!.zScore.toFixed(2)})`,
      );
      expect(result!.message).not.toContain('below normal');
    });

    it('prints a counter-derived rate with a /s unit and keeps a fractional baseline', () => {
      const buffer = new MetricBuffer(MetricType.KEYSPACE_MISSES, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(MetricType.KEYSPACE_MISSES, {
        consecutiveRequired: 1,
        cooldownMs: 0,
      });
      for (let i = 0; i < 30; i++) buffer.addSample(i % 2 === 0 ? 0.2 : 0.4, i * 1000);
      const result = detector.detect(buffer, 50, 50000);

      expect(result!.message).toContain('Value: 50/s, Baseline: 0.3/s ');
    });

    it('shows a fractional threshold and value without rounding them together', () => {
      const buffer = new MetricBuffer(MetricType.ERROR_REPLIES, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(
        MetricType.ERROR_REPLIES,
        { warningThreshold: 1.2, criticalThreshold: 50, consecutiveRequired: 1, cooldownMs: 0 },
        { absoluteBelowMean: true },
      );
      for (let i = 0; i < 30; i++) buffer.addSample(10 + (i % 2), i * 1000);
      const result = detector.detect(buffer, 1.4, 50000);

      expect(result!.message).toContain('Value: 1.4, Threshold: 1.2 ');
    });

    it('keeps close readings and thresholds apart in the message', () => {
      const buffer = new MetricBuffer(MetricType.ERROR_REPLIES, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(
        MetricType.ERROR_REPLIES,
        { warningThreshold: 1000, criticalThreshold: 5000, consecutiveRequired: 1, cooldownMs: 0 },
        { absoluteBelowMean: true },
      );
      for (let i = 0; i < 30; i++) buffer.addSample(4000 + (i % 2), i * 1000);
      const result = detector.detect(buffer, 1001, 50000);

      expect(result!.message).toContain('Value: 1001, Threshold: 1000 ');
    });

    it('describes a burst on a quiet metric without a percentage', () => {
      const buffer = new MetricBuffer(MetricType.ERROR_REPLIES, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(MetricType.ERROR_REPLIES, {
        warningThreshold: 10,
        criticalThreshold: 200,
        consecutiveRequired: 1,
        cooldownMs: 0,
      });
      for (let i = 0; i < 30; i++) buffer.addSample(0, i * 1000);

      const result = detector.detect(buffer, 500, 50000);

      expect(result!.message).toContain('above threshold. Value: 500, Threshold: 200 ');
      expect(result!.message).not.toMatch(/Infinity|NaN/);
    });

    it('prints a large reading in full next to its threshold', () => {
      const buffer = new MetricBuffer(MetricType.ERROR_REPLIES, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(
        MetricType.ERROR_REPLIES,
        { warningThreshold: 1_000_000, criticalThreshold: 5_000_000, consecutiveRequired: 1, cooldownMs: 0 },
        { absoluteBelowMean: true },
      );
      for (let i = 0; i < 30; i++) buffer.addSample(4_000_000 + (i % 2), i * 1000);
      const result = detector.detect(buffer, 1_000_004, 50000);

      expect(result!.message).toContain('Value: 1000004, Threshold: 1000000 ');
    });

    it('words an alert by the absolute threshold that set its severity', () => {
      const buffer = new MetricBuffer(MetricType.ERROR_REPLIES, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(MetricType.ERROR_REPLIES, {
        warningThreshold: 50,
        criticalThreshold: 500,
        consecutiveRequired: 1,
        cooldownMs: 0,
      });
      for (let i = 0; i < 30; i++) buffer.addSample(38 + (i % 2) * 20, i * 1000);
      const result = detector.detect(buffer, 52, 50000);

      expect(result!.zScore).toBeLessThan(2);
      expect(result!.message).toBe(
        'WARNING: error_replies above threshold. Value: 52, Threshold: 50 ' +
          `(Baseline: 48, Z-score: ${result!.zScore.toFixed(2)})`,
      );
    });

    it('names the absolute threshold when it ties a below-mean z-score', () => {
      const buffer = new MetricBuffer(MetricType.CONNECTIONS, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(
        MetricType.CONNECTIONS,
        {
          criticalZScore: 10,
          warningThreshold: 400,
          criticalThreshold: 5000,
          consecutiveRequired: 1,
          cooldownMs: 0,
          detectDrops: true,
        },
        { absoluteBelowMean: true },
      );
      for (let i = 0; i < 30; i++) buffer.addSample(900 + (i % 2) * 200, i * 1000);
      const result = detector.detect(buffer, 500, 50000);

      expect(result!.anomalyType).toBe(AnomalyType.SPIKE);
      expect(result!.threshold).toBe(400);
      expect(result!.message).toContain('above threshold. Value: 500, Threshold: 400 ');
    });

    it('keeps a z-score CRITICAL over an absolute WARNING by default', () => {
      const buffer = new MetricBuffer(MetricType.ACL_DENIED, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(
        MetricType.ACL_DENIED,
        toSpikeDetectorConfig(DETECTOR_DEFAULTS[ApiMetricType.acl_denied]),
        { absoluteBelowMean: true },
      );
      for (let i = 0; i < 30; i++) buffer.addSample(0, i * 1000);
      buffer.addSample(40, 30_000);
      const results = [30_000, 31_000, 32_000].map((t) => detector.detect(buffer, 40, t));
      const result = results.find((r) => r !== null);

      expect(result!.severity).toBe(AnomalySeverity.CRITICAL);
      expect(result!.message).toContain('acl_denied spike detected');
    });

    it('lets an absolute WARNING outrank a z-score CRITICAL when the threshold sets the severity', () => {
      const buffer = new MetricBuffer(MetricType.CONNECTIONS, 100, MIN_SAMPLES);
      const config = {
        warningThreshold: 150,
        criticalThreshold: 1000,
        consecutiveRequired: 1,
        cooldownMs: 0,
      };
      for (let i = 0; i < 30; i++) buffer.addSample(100 + (i % 2), i * 1000);

      const byZScore = new SpikeDetector(MetricType.CONNECTIONS, config).detect(buffer, 200, 50000);
      const result = new SpikeDetector(MetricType.CONNECTIONS, config, {
        thresholdSetsSeverity: true,
      }).detect(buffer, 200, 50000);

      expect(byZScore!.severity).toBe(AnomalySeverity.CRITICAL);
      expect(result!.zScore).toBeGreaterThan(3);
      expect(result!.severity).toBe(AnomalySeverity.WARNING);
      expect(result!.threshold).toBe(150);
      expect(result!.message).toContain('connections above threshold. Value: 200, Threshold: 150 ');
    });

    describe('zScoreCritical', () => {
      const quietBuffer = () => {
        const buffer = new MetricBuffer(MetricType.ERROR_REPLIES, 100, MIN_SAMPLES);
        for (let i = 0; i < 30; i++) buffer.addSample(i % 2, i * 1000);
        return buffer;
      };
      const detector = () =>
        new SpikeDetector(
          MetricType.ERROR_REPLIES,
          { warningThreshold: 200, criticalThreshold: 2000, consecutiveRequired: 1, cooldownMs: 0 },
          { zScoreCritical: false },
        );

      it('caps a z-score severity at warning', () => {
        const result = detector().detect(quietBuffer(), 30, 50_000);

        expect(result!.zScore).toBeGreaterThan(5);
        expect(result!.severity).toBe(AnomalySeverity.WARNING);
      });

      it('still goes critical from the absolute threshold', () => {
        expect(detector().detect(quietBuffer(), 2000, 50_000)!.severity).toBe(
          AnomalySeverity.CRITICAL,
        );
      });
    });

    it('resets the consecutive count on a below-mean sample under the threshold', () => {
      const buffer = new MetricBuffer(MetricType.ERROR_REPLIES, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(
        MetricType.ERROR_REPLIES,
        { warningThreshold: 200, criticalThreshold: 2000, consecutiveRequired: 2, cooldownMs: 0 },
        { absoluteBelowMean: true },
      );
      for (let i = 0; i < 30; i++) buffer.addSample(1000 + (i % 2) * 100, i * 1000);
      expect(detector.detect(buffer, 300, 50000)).toBeNull();
      expect(detector.detect(buffer, 30, 51000)).toBeNull();
      expect(detector.detect(buffer, 300, 52000)).toBeNull();
      expect(detector.detect(buffer, 300, 53000)).not.toBeNull();
    });

    it('keeps the consecutive count across a below-mean sample without the opt-in', () => {
      const buffer = new MetricBuffer(MetricType.FRAGMENTATION_RATIO, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(MetricType.FRAGMENTATION_RATIO, {
        warningThreshold: 1.5,
        criticalThreshold: 3,
        warningZScore: 999,
        criticalZScore: 999,
        consecutiveRequired: 2,
        cooldownMs: 0,
      });
      for (let i = 0; i < 30; i++) buffer.addSample(1.7 + (i % 2) * 0.2, i * 1000);
      expect(detector.detect(buffer, 1.9, 50000)).toBeNull();
      expect(detector.detect(buffer, 1.7, 51000)).toBeNull();
      expect(detector.detect(buffer, 1.9, 52000)).not.toBeNull();
    });

    it('fires a below-mean value over the critical threshold when warning is disabled', () => {
      const buffer = new MetricBuffer(MetricType.ACL_DENIED, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(
        MetricType.ACL_DENIED,
        {
          warningThreshold: Infinity,
          criticalThreshold: 50,
          consecutiveRequired: 1,
          cooldownMs: 0,
        },
        { absoluteBelowMean: true },
      );
      for (let i = 0; i < 30; i++) buffer.addSample(1000 + (i % 2) * 100, i * 1000);
      const result = detector.detect(buffer, 60, 50000);
      expect(result).not.toBeNull();
      expect(result!.anomalyType).toBe(AnomalyType.SPIKE);
      expect(result!.severity).toBe(AnomalySeverity.CRITICAL);
    });

    it('still ignores a below-mean value under the absolute threshold', () => {
      const buffer = new MetricBuffer(MetricType.ACL_DENIED, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(MetricType.ACL_DENIED, {
        warningThreshold: 10,
        criticalThreshold: 50,
        consecutiveRequired: 1,
        cooldownMs: 0,
      });
      for (let i = 0; i < 30; i++) buffer.addSample(1000 + (i % 2) * 100, i * 1000);
      expect(detector.detect(buffer, 5, 50000)).toBeNull();
    });

    it('still labels a below-threshold value with a negative z-score as a drop', () => {
      const buffer = new MetricBuffer(MetricType.ACL_DENIED, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(MetricType.ACL_DENIED, {
        warningThreshold: 10,
        criticalThreshold: 50,
        detectDrops: true,
        consecutiveRequired: 1,
        cooldownMs: 0,
      });
      for (let i = 0; i < 30; i++) buffer.addSample(1000 + (i % 2) * 100, i * 1000);
      const result = detector.detect(buffer, 5, 50000);
      expect(result).not.toBeNull();
      expect(result!.zScore).toBeLessThan(0);
      expect(result!.anomalyType).toBe(AnomalyType.DROP);
    });

    it('holds a value pinned over the threshold at z = 0 to one alert per cooldown', () => {
      const buffer = new MetricBuffer(MetricType.ACL_DENIED, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(MetricType.ACL_DENIED, {
        warningThreshold: 10,
        criticalThreshold: 50,
        consecutiveRequired: 1,
        cooldownMs: 30000,
      });
      fillBuffer(buffer, 30, 20);
      const fired: number[] = [];
      for (let t = 50000; t < 110000; t += 1000) {
        const result = detector.detect(buffer, 20, t);
        if (result) {
          expect(result.zScore).toBe(0);
          fired.push(t);
        }
      }
      expect(fired).toEqual([50000, 80000]);
    });

    it('holds a value over the threshold but below the mean to one alert per cooldown', () => {
      const buffer = new MetricBuffer(MetricType.ACL_DENIED, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(
        MetricType.ACL_DENIED,
        { warningThreshold: 10, criticalThreshold: 50, consecutiveRequired: 1, cooldownMs: 30000 },
        { absoluteBelowMean: true },
      );
      for (let i = 0; i < 30; i++) buffer.addSample(1000 + (i % 2) * 100, i * 1000);
      const fired: number[] = [];
      for (let t = 50000; t < 110000; t += 1000) {
        if (detector.detect(buffer, 60, t)) {
          fired.push(t);
        }
      }
      expect(fired).toEqual([50000, 80000]);
    });
  });

  describe('minimum value gate', () => {
    it('ignores a z-score spike below minValue and resets the consecutive count', () => {
      const buffer = new MetricBuffer(MetricType.ERROR_REPLIES, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(
        MetricType.ERROR_REPLIES,
        { warningZScore: 3, criticalZScore: 5, consecutiveRequired: 2, cooldownMs: 0 },
        { minValue: 20 },
      );
      for (let i = 0; i < 30; i++) buffer.addSample(i === 29 ? 1 : 0, i * 1000);
      expect(detector.detect(buffer, 1, 30000)).toBeNull();
      buffer.addSample(1, 31000);
      expect(detector.detect(buffer, 1, 31000)).toBeNull();
      buffer.addSample(50, 32000);
      expect(detector.detect(buffer, 50, 32000)).toBeNull();
      buffer.addSample(60, 33000);
      expect(detector.detect(buffer, 60, 33000)).not.toBeNull();
    });

    it('lets a value that crosses the absolute threshold through the gate', () => {
      const buffer = new MetricBuffer(MetricType.ERROR_REPLIES, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(
        MetricType.ERROR_REPLIES,
        {
          warningThreshold: 10,
          criticalThreshold: 2000,
          warningZScore: 3,
          criticalZScore: 5,
          consecutiveRequired: 1,
          cooldownMs: 0,
        },
        { minValue: 20, absoluteBelowMean: true },
      );
      for (let i = 0; i < 30; i++) buffer.addSample(30, i * 1000);
      buffer.addSample(15, 30000);

      const anomaly = detector.detect(buffer, 15, 30000);

      expect(anomaly).toMatchObject({ severity: AnomalySeverity.WARNING, threshold: 10 });
    });

    it('still gates a value below both the floor and the absolute threshold', () => {
      const buffer = new MetricBuffer(MetricType.ERROR_REPLIES, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(
        MetricType.ERROR_REPLIES,
        {
          warningThreshold: 10,
          criticalThreshold: 2000,
          warningZScore: 3,
          criticalZScore: 5,
          consecutiveRequired: 1,
          cooldownMs: 0,
        },
        { minValue: 20 },
      );
      for (let i = 0; i < 30; i++) buffer.addSample(0, i * 1000);
      buffer.addSample(5, 30000);

      expect(detector.detect(buffer, 5, 30000)).toBeNull();
    });
  });

  describe('consecutive sample requirement', () => {
    it('does not fire until consecutiveRequired samples reached', () => {
      const buffer = new MetricBuffer(MetricType.CONNECTIONS, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(MetricType.CONNECTIONS, {
        warningThreshold: 10,
        criticalThreshold: 50,
        consecutiveRequired: 3,
        cooldownMs: 0,
        warningZScore: 999,
        criticalZScore: 999,
      });
      fillBuffer(buffer, 30, 5);

      // Anomalous value=15 (above warningThreshold=10)
      expect(detector.detect(buffer, 15, 1000)).toBeNull(); // 1st
      buffer.addSample(15, 1000);
      expect(detector.detect(buffer, 15, 2000)).toBeNull(); // 2nd
      buffer.addSample(15, 2000);
      const result = detector.detect(buffer, 15, 3000); // 3rd → fires
      expect(result).not.toBeNull();
      expect(result!.severity).toBe(AnomalySeverity.WARNING);
    });

    it('resets consecutive counter on normal value', () => {
      // Use a large buffer so adding a few anomalous samples doesn't shift baseline much
      const buffer = new MetricBuffer(MetricType.CONNECTIONS, 1000, MIN_SAMPLES);
      const detector = new SpikeDetector(MetricType.CONNECTIONS, {
        warningThreshold: 10,
        consecutiveRequired: 3,
        cooldownMs: 0,
        warningZScore: 999,
        criticalZScore: 999,
      });
      fillBuffer(buffer, 200, 5);

      // 2 anomalous (above warningThreshold=10), then 1 normal → resets
      expect(detector.detect(buffer, 15, 1000)).toBeNull(); // 1st
      expect(detector.detect(buffer, 15, 2000)).toBeNull(); // 2nd
      expect(detector.detect(buffer, 5, 3000)).toBeNull(); // normal → resets counter

      // Now need 3 more consecutive to fire again
      expect(detector.detect(buffer, 15, 4000)).toBeNull(); // 1st again
      expect(detector.detect(buffer, 15, 5000)).toBeNull(); // 2nd again
      const result = detector.detect(buffer, 15, 6000); // 3rd → fires
      expect(result).not.toBeNull();
    });
  });

  describe('cooldown suppression', () => {
    it('suppresses alerts during cooldown period', () => {
      const buffer = new MetricBuffer(MetricType.CONNECTIONS, 100, MIN_SAMPLES);
      const detector = new SpikeDetector(MetricType.CONNECTIONS, {
        warningThreshold: 10,
        consecutiveRequired: 1,
        cooldownMs: 60000,
        warningZScore: 999,
        criticalZScore: 999,
      });
      fillBuffer(buffer, 30, 5);

      // First alert fires
      const first = detector.detect(buffer, 15, 1000);
      expect(first).not.toBeNull();

      // Within cooldown → suppressed
      buffer.addSample(15, 1000);
      expect(detector.detect(buffer, 15, 30000)).toBeNull();

      // After cooldown → fires again
      buffer.addSample(15, 30000);
      const after = detector.detect(buffer, 15, 70000);
      expect(after).not.toBeNull();
    });
  });

  describe('getConfig', () => {
    it('returns a copy of the resolved configuration', () => {
      const detector = new SpikeDetector(MetricType.CONNECTIONS);
      const config = detector.getConfig();
      expect(config.warningZScore).toBe(2.0);
      expect(config.criticalZScore).toBe(3.0);
      expect(config.consecutiveRequired).toBe(3);
      expect(config.cooldownMs).toBe(60000);
      expect(config.detectDrops).toBe(false);
    });
  });

  describe('updateConfig', () => {
    it('preserves detectDrops set at construction', () => {
      const detector = new SpikeDetector(MetricType.CPU_UTILIZATION, { detectDrops: true });
      detector.updateConfig({ ...detector.getConfig(), warningZScore: 2.2, detectDrops: false });
      expect(detector.getConfig().detectDrops).toBe(true);
      expect(detector.getConfig().warningZScore).toBe(2.2);
    });
  });
  describe('noise floors', () => {
    const defaultsFor = (metric: ApiMetricType) => toSpikeDetectorConfig(DETECTOR_DEFAULTS[metric]);

    function flatFragmentationBuffer(): MetricBuffer {
      const buffer = new MetricBuffer(MetricType.FRAGMENTATION_RATIO, 300, 30);
      for (let i = 0; i < 300; i++) buffer.addSample(i % 2 ? 1.001 : 1.0, i * 1000);
      return buffer;
    }

    function feed(detector: SpikeDetector, buffer: MetricBuffer, value: number, polls: number) {
      const results = [];
      for (let t = 0; t < polls; t++) {
        const timestamp = 300_000 + t * 1000;
        buffer.addSample(value, timestamp);
        results.push(detector.detect(buffer, value, timestamp));
      }
      return results;
    }

    it('ignores a fragmentation_ratio move from 1.00 to 1.02 with the default floors', () => {
      const detector = new SpikeDetector(
        MetricType.FRAGMENTATION_RATIO,
        defaultsFor(ApiMetricType.fragmentation_ratio),
      );
      expect(feed(detector, flatFragmentationBuffer(), 1.02, 5)).toEqual([null, null, null, null, null]);
    });

    it('raises the old fragmentation_ratio finding when every floor is set to 0', () => {
      const detector = new SpikeDetector(MetricType.FRAGMENTATION_RATIO, {
        ...defaultsFor(ApiMetricType.fragmentation_ratio),
        minAbsoluteChange: 0,
        minRelativeChange: 0,
        minStdDev: 0,
      });
      const results = feed(detector, flatFragmentationBuffer(), 1.02, 5);
      expect(results.slice(0, 4)).toEqual([null, null, null, null]);
      expect(results[4]!.severity).toBe(AnomalySeverity.CRITICAL);
      expect(results[4]!.message).toContain('fragmentation_ratio spike detected');
    });

    it('raises a real fragmentation_ratio jump as a WARNING from the absolute threshold', () => {
      const detector = new SpikeDetector(
        MetricType.FRAGMENTATION_RATIO,
        defaultsFor(ApiMetricType.fragmentation_ratio),
        { thresholdSetsSeverity: true },
      );
      const results = feed(detector, flatFragmentationBuffer(), 1.6, 5);
      expect(results.slice(0, 4)).toEqual([null, null, null, null]);
      expect(Math.abs(results[4]!.zScore)).toBeGreaterThan(3);
      expect(results[4]!.severity).toBe(AnomalySeverity.WARNING);
      expect(results[4]!.message).toContain('fragmentation_ratio above threshold');
    });

    it('never gates the absolute threshold path', () => {
      const detector = new SpikeDetector(MetricType.FRAGMENTATION_RATIO, {
        ...defaultsFor(ApiMetricType.fragmentation_ratio),
        minAbsoluteChange: 10,
      });
      const results = feed(detector, flatFragmentationBuffer(), 1.6, 5);
      expect(results.slice(0, 4)).toEqual([null, null, null, null]);
      expect(results[4]!.severity).toBe(AnomalySeverity.WARNING);
      expect(results[4]!.message).toContain('fragmentation_ratio above threshold');
    });

    function zeroSlowlogBuffer(): MetricBuffer {
      const buffer = new MetricBuffer(MetricType.SLOWLOG_LAST_ID, 300, 30);
      for (let i = 0; i < 299; i++) buffer.addSample(0, i * 1000);
      return buffer;
    }

    it('ignores a single new slowlog entry', () => {
      const detector = new SpikeDetector(
        MetricType.SLOWLOG_LAST_ID,
        defaultsFor(ApiMetricType.slowlog_last_id),
      );
      const buffer = zeroSlowlogBuffer();
      buffer.addSample(1, 299_000);
      expect(detector.detect(buffer, 1, 299_000)).toBeNull();
    });

    it('raises five new slowlog entries with z measured against the stddev floor', () => {
      const detector = new SpikeDetector(
        MetricType.SLOWLOG_LAST_ID,
        defaultsFor(ApiMetricType.slowlog_last_id),
      );
      const buffer = zeroSlowlogBuffer();
      buffer.addSample(5, 299_000);
      const mean = buffer.getMean();
      const usedStdDev = Math.max(buffer.getStdDev(), 0.5);

      const result = detector.detect(buffer, 5, 299_000);

      expect(result!.severity).toBe(AnomalySeverity.CRITICAL);
      expect(result!.stdDev).toBe(usedStdDev);
      expect(result!.zScore).toBeCloseTo((5 - mean) / usedStdDev, 10);
      expect(result!.message).toContain(`Z-score: ${((5 - mean) / usedStdDev).toFixed(2)}`);
    });

    function quietCpuBuffer(): MetricBuffer {
      const buffer = new MetricBuffer(MetricType.CPU_UTILIZATION, 300, 30);
      for (let i = 0; i < 300; i++) buffer.addSample(1.5 + (i % 2 ? 0.1 : -0.1), i * 1000);
      return buffer;
    }

    it('ignores cpu_utilization moving under a tenth of a core', () => {
      const detector = new SpikeDetector(MetricType.CPU_UTILIZATION, {
        ...defaultsFor(ApiMetricType.cpu_utilization),
        detectDrops: true,
      });
      expect(feed(detector, quietCpuBuffer(), 2.2, 3)).toEqual([null, null, null]);
    });

    it('raises cpu_utilization at 40% and prints it as a percentage', () => {
      const detector = new SpikeDetector(MetricType.CPU_UTILIZATION, {
        ...defaultsFor(ApiMetricType.cpu_utilization),
        detectDrops: true,
      });
      const results = feed(detector, quietCpuBuffer(), 40, 3);
      expect(results[2]!.severity).toBe(AnomalySeverity.CRITICAL);
      expect(results[2]!.message).toContain('Value: 40.0%, Baseline: ');
      expect(results[2]!.message).toMatch(/Baseline: \d+\.\d%/);
    });

    it('resets the consecutive run when a sample fails a floor', () => {
      const buffer = new MetricBuffer(MetricType.CONNECTIONS, 100, MIN_SAMPLES);
      for (let i = 0; i < 30; i++) buffer.addSample(100 + (i % 2), i * 1000);
      const detector = new SpikeDetector(MetricType.CONNECTIONS, {
        warningZScore: 2,
        criticalZScore: 3,
        consecutiveRequired: 3,
        cooldownMs: 0,
        minAbsoluteChange: 5,
      });

      expect(detector.detect(buffer, 110, 1_000)).toBeNull();
      expect(detector.detect(buffer, 103, 2_000)).toBeNull();
      expect(detector.detect(buffer, 110, 3_000)).toBeNull();
      expect(detector.detect(buffer, 110, 4_000)).toBeNull();
      expect(detector.detect(buffer, 110, 5_000)).not.toBeNull();
    });

    it.each([
      ['minimum change', { minAbsoluteChange: 5 }],
      ['minimum relative change', { minRelativeChange: 0.05 }],
    ])('resets the run on a below-floor drop with drops off (%s)', (_, floor) => {
      const buffer = new MetricBuffer(MetricType.CONNECTIONS, 100, MIN_SAMPLES);
      for (let i = 0; i < 30; i++) buffer.addSample(100 + (i % 2), i * 1000);
      const detector = new SpikeDetector(MetricType.CONNECTIONS, {
        warningZScore: 2,
        criticalZScore: 3,
        consecutiveRequired: 3,
        cooldownMs: 0,
        ...floor,
      });

      expect(detector.detect(buffer, 120, 1_000)).toBeNull();
      expect(detector.detect(buffer, 99, 2_000)).toBeNull();
      expect(detector.detect(buffer, 120, 3_000)).toBeNull();
      expect(detector.detect(buffer, 120, 4_000)).toBeNull();
      expect(detector.detect(buffer, 120, 5_000)!.severity).toBe(AnomalySeverity.CRITICAL);
    });

    it('keeps a below-mean absolute breach in the run when it fails a floor', () => {
      const buffer = new MetricBuffer(MetricType.CONNECTIONS, 100, MIN_SAMPLES);
      for (let i = 0; i < 30; i++) buffer.addSample(100 + (i % 2), i * 1000);
      const detector = new SpikeDetector(
        MetricType.CONNECTIONS,
        {
          warningThreshold: 90,
          consecutiveRequired: 3,
          cooldownMs: 0,
          minAbsoluteChange: 5,
        },
        { absoluteBelowMean: true },
      );

      expect(detector.detect(buffer, 120, 1_000)).toBeNull();
      expect(detector.detect(buffer, 99, 2_000)).toBeNull();
      expect(detector.detect(buffer, 120, 3_000)).not.toBeNull();
    });

    it('applies the relative floor against the mean', () => {
      const buffer = new MetricBuffer(MetricType.CONNECTIONS, 100, MIN_SAMPLES);
      for (let i = 0; i < 30; i++) buffer.addSample(100 + (i % 2), i * 1000);
      const relative = new SpikeDetector(MetricType.CONNECTIONS, {
        consecutiveRequired: 1,
        cooldownMs: 0,
        minRelativeChange: 0.2,
      });
      expect(relative.detect(buffer, 110, 1_000)).toBeNull();
      expect(relative.detect(buffer, 130, 2_000)).not.toBeNull();
    });

    it('lets any change over a zero mean clear the relative floor', () => {
      const zeros = new MetricBuffer(MetricType.BLOCKED_CLIENTS, 100, MIN_SAMPLES);
      for (let i = 0; i < 30; i++) zeros.addSample(0, i * 1000);
      const onZeroMean = new SpikeDetector(MetricType.BLOCKED_CLIENTS, {
        consecutiveRequired: 1,
        cooldownMs: 0,
        minRelativeChange: 10,
        minStdDev: 0.5,
      });
      expect(zeros.getMean()).toBe(0);
      expect(onZeroMean.detect(zeros, 0, 30_000)).toBeNull();
      expect(onZeroMean.detect(zeros, 4, 31_000)).not.toBeNull();
    });

    it('applies the floors to drops', () => {
      const buffer = new MetricBuffer(MetricType.CPU_UTILIZATION, 100, MIN_SAMPLES);
      for (let i = 0; i < 30; i++) buffer.addSample(50 + (i % 2), i * 1000);
      const detector = new SpikeDetector(MetricType.CPU_UTILIZATION, {
        detectDrops: true,
        consecutiveRequired: 1,
        cooldownMs: 0,
        minAbsoluteChange: 10,
      });
      expect(detector.detect(buffer, 45, 1_000)).toBeNull();
      expect(detector.detect(buffer, 20, 2_000)!.anomalyType).toBe(AnomalyType.DROP);
    });

    it('prints small values with up to two decimals', () => {
      const buffer = new MetricBuffer(MetricType.BLOCKED_CLIENTS, 100, MIN_SAMPLES);
      for (let i = 0; i < 30; i++) buffer.addSample(1 + (i % 2) * 0.25, i * 1000);
      const detector = new SpikeDetector(MetricType.BLOCKED_CLIENTS, {
        consecutiveRequired: 1,
        cooldownMs: 0,
      });
      expect(detector.detect(buffer, 6.5, 1_000)!.message).toContain('Value: 6.5, Baseline: 1.13 ');
    });
  });

  describe('level shift re-baseline', () => {
    function fireIndexes(values: number[], config: Record<string, number> = {}, pollMs = 1000): number[] {
      const buffer = new MetricBuffer(MetricType.OPS_PER_SEC);
      const detector = new SpikeDetector(MetricType.OPS_PER_SEC, config);
      const fired: number[] = [];
      values.forEach((value, i) => {
        buffer.addSample(value, i * pollMs);
        if (detector.detect(buffer, value, i * pollMs)) fired.push(i);
      });
      return fired;
    }

    const idle = Array.from({ length: 300 }, () => 13);
    const ramp = Array.from({ length: 240 }, (_, i) => 340 + 1.5 * i);

    it('fires once on a level shift ramp', () => {
      expect(fireIndexes([...idle, ...ramp])).toEqual([302]);
    });

    it('still fires on a second, larger move after re-baselining', () => {
      const fired = fireIndexes([...idle, ...ramp.slice(0, 100), ...Array.from({ length: 60 }, () => 3000)]);
      expect(fired[0]).toBe(302);
      expect(fired.some((i) => i >= 400)).toBe(true);
    });

    it.each([303, 305, 310, 325, 335, 345])('fires on a larger move that starts at %i, inside the first cooldown', (start) => {
      const fired = fireIndexes([
        ...idle,
        ...ramp.slice(0, start - 300),
        ...Array.from({ length: 120 }, () => 3000),
      ]);
      expect(fired[0]).toBe(302);
      expect(fired.some((i) => i >= start)).toBe(true);
    });

    it.each(['skipSample', 'resetRun'] as const)(
      'with samples left out by %s while a level shift is confirmed',
      (method) => {
        const buffer = new MetricBuffer(MetricType.OPS_PER_SEC);
        const detector = new SpikeDetector(MetricType.OPS_PER_SEC, {});
        const values = [...idle, ...Array.from({ length: 200 }, () => 2000)];
        const fired: number[] = [];
        values.forEach((value, i) => {
          // Samples 310..324 are left out, as during the monitor's own key scan.
          if (i >= 310 && i < 325) {
            detector[method]();
            return;
          }
          buffer.addSample(value, i * 1000);
          if (detector.detect(buffer, value, i * 1000)) fired.push(i);
        });

        // One sustained change is one alert; resetRun drops the shift being
        // confirmed and reports it a second time.
        expect(fired.length).toBe(method === 'skipSample' ? 1 : 2);
      },
    );

    const opsFloors = { minAbsoluteChange: 100, minRelativeChange: 0.5 };

    it('fires on a smaller second step that clears the noise floors', () => {
      const values = [
        ...idle,
        ...Array.from({ length: 10 }, () => 340),
        ...Array.from({ length: 120 }, () => 600),
      ];
      const fired = fireIndexes(values, opsFloors);
      expect(fired[0]).toBe(302);
      expect(fired.some((i) => i >= 310)).toBe(true);
    });

    it('fires once on a ramp that stays inside the noise floors', () => {
      expect(fireIndexes([...idle, ...ramp], opsFloors)).toEqual([302]);
    });

    it('a one-sample jump inside the level shift keeps the cooldown', () => {
      const blip = [...ramp];
      blip[3] = 1000;
      expect(fireIndexes([...idle, ...blip])).toEqual([302]);
    });

    it('a rejected blip stays out of the new baseline', () => {
      const level = ramp.slice(0, 34);
      level[25] = 1000;
      const fired = fireIndexes([...idle, ...level, ...Array.from({ length: 60 }, () => 489.5)]);
      expect(fired[0]).toBe(302);
      expect(fired.some((i) => i >= 334)).toBe(true);
    });

    it('holds no more step samples than the buffer keeps', () => {
      const buffer = new MetricBuffer(MetricType.CONNECTIONS);
      const detector = new SpikeDetector(MetricType.CONNECTIONS, { minAbsoluteChange: 0, minRelativeChange: 0 });
      const values = [
        ...Array.from({ length: 300 }, (_, i) => (i % 2 === 0 ? 0 : 100)),
        ...Array.from({ length: 13 }, () => 164),
        ...Array.from({ length: 900 }, () => 166),
      ];
      values.forEach((value, i) => {
        buffer.addSample(value, i * 1000);
        detector.detect(buffer, value, i * 1000);
      });
      const internals = detector as unknown as Record<string, { rejected: Set<unknown> } | null>;
      const held = internals.pendingStep?.rejected.size ?? internals.levelShift?.rejected.size ?? 0;
      expect(held).toBeGreaterThan(0);
      expect(held).toBeLessThanOrEqual(buffer.getSampleCount());
    });

    it('a normal sample after the re-baseline restarts the consecutive count', () => {
      const fired = fireIndexes([...idle, ...ramp.slice(0, 33), 1000, 400, 1000, 1000, 1000]);
      expect(fired[0]).toBe(302);
      expect(fired).not.toContain(336);
      expect(fired).toContain(337);
    });

    it('keeps the cooldown for an absolute breach that has not moved since the alert', () => {
      const buffer = new MetricBuffer(MetricType.FRAGMENTATION_RATIO);
      const detector = new SpikeDetector(
        MetricType.FRAGMENTATION_RATIO,
        { warningThreshold: 1.5, criticalThreshold: 2.0, cooldownMs: 120_000 },
        { thresholdSetsSeverity: true },
      );
      const fired: number[] = [];
      [...Array.from({ length: 300 }, () => 1.0), ...Array.from({ length: 200 }, () => 3.5)].forEach(
        (value, i) => {
          buffer.addSample(value, i * 1000);
          if (detector.detect(buffer, value, i * 1000)) fired.push(i);
        },
      );
      expect(fired[0]).toBe(302);
      expect(fired[1] - fired[0]).toBeGreaterThanOrEqual(120);
    });

    describe('when the cooldown ends before levelShiftSamples polls', () => {
      const shift = [...idle, ...Array.from({ length: 120 }, () => 340)];

      it.each([
        ['a 3 s poll', {}, 3000],
        ['a 20 s cooldown', { cooldownMs: 20_000 }, 1000],
        ['a 1.1 s poll and 30 s cooldown', { cooldownMs: 30_000 }, 1100],
      ])('re-baselines with %s', (_label, config, pollMs) => {
        const fired = fireIndexes(shift, config, pollMs);
        const unchanged = fireIndexes(shift, { ...config, levelShiftSamples: 0 }, pollMs);
        expect(fired.length).toBeLessThan(unchanged.length);
        expect(fired.every((i) => i < 300 + 2 + 30)).toBe(true);
      });
    });

    it("levelShiftSamples 0 keeps today's behaviour", () => {
      expect(fireIndexes([...idle, ...ramp], { levelShiftSamples: 0 })).toEqual([302, 364]);
    });
  });
});
