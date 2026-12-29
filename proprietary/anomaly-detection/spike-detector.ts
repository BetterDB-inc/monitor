import { randomUUID } from 'crypto';
import { MetricBuffer } from './metric-buffer';
import {
  MetricType,
  AnomalyEvent,
  AnomalySeverity,
  AnomalyType,
  SpikeDetectorConfig,
  COUNTER_RATE_METRICS,
  DEFAULT_LEVEL_SHIFT_SAMPLES,
  MetricSample,
} from './types';

export interface SpikeDetectorOptions {
  minValue?: number;
  zScoreCritical?: boolean;
  absoluteBelowMean?: boolean;
  thresholdSetsSeverity?: boolean;
}

interface LevelShift {
  direction: 1 | -1;
  count: number;
  sum: number;
  sumSquares: number;
  rejected: Set<MetricSample>;
  baseline: number;
  alertValue: number;
}

const MIN_LEVEL_SAMPLES = 10;

interface ConsecutiveCounter {
  count: number;
  lastValue: number;
  lastTimestamp: number;
}

export class SpikeDetector {
  private config: Required<SpikeDetectorConfig>;
  private consecutiveCounts = new Map<MetricType, ConsecutiveCounter>();
  private lastAlertTime = new Map<MetricType, number>();
  private levelShift: LevelShift | null = null;
  private cooldownWaived = false;
  private pendingStep: LevelShift | null = null;
  private readonly options: Required<SpikeDetectorOptions>;

  constructor(
    private readonly metricType: MetricType,
    config: SpikeDetectorConfig = {},
    options: SpikeDetectorOptions = {},
  ) {
    this.options = {
      minValue: options.minValue ?? Number.NEGATIVE_INFINITY,
      zScoreCritical: options.zScoreCritical ?? true,
      absoluteBelowMean: options.absoluteBelowMean ?? false,
      thresholdSetsSeverity: options.thresholdSetsSeverity ?? false,
    };
    // Set defaults
    this.config = {
      warningZScore: config.warningZScore ?? 2.0,
      criticalZScore: config.criticalZScore ?? 3.0,
      warningThreshold: config.warningThreshold ?? Number.POSITIVE_INFINITY,
      criticalThreshold: config.criticalThreshold ?? Number.POSITIVE_INFINITY,
      consecutiveRequired: config.consecutiveRequired ?? 3,
      cooldownMs: config.cooldownMs ?? 60000, // 1 minute default
      detectDrops: config.detectDrops ?? false,
      minAbsoluteChange: config.minAbsoluteChange ?? 0,
      minRelativeChange: config.minRelativeChange ?? 0,
      minStdDev: config.minStdDev ?? 0,
      levelShiftSamples: config.levelShiftSamples ?? DEFAULT_LEVEL_SHIFT_SAMPLES,
    };
  }

  /**
   * A sample was left out on purpose. The run of consecutive readings is
   * broken, but a level shift being confirmed is kept: dropping it would
   * report one sustained change twice.
   */
  skipSample(): void {
    this.consecutiveCounts.delete(this.metricType);
  }

  resetRun(): void {
    this.consecutiveCounts.delete(this.metricType);
    this.levelShift = null;
    if (this.pendingStep) {
      this.cooldownWaived = false;
      this.pendingStep = null;
    }
  }

  detect(buffer: MetricBuffer, currentValue: number, timestamp: number): AnomalyEvent | null {
    if (!buffer.isReady()) {
      return null;
    }

    this.trackLevelShift(buffer, currentValue);

    // Check cooldown
    const lastAlert = this.lastAlertTime.get(this.metricType);
    const inCooldown = !!lastAlert && timestamp - lastAlert < this.config.cooldownMs;
    if (inCooldown && !this.cooldownWaived) {
      return null;
    }

    const mean = buffer.getMean();
    const stdDev = Math.max(buffer.getStdDev(), this.config.minStdDev);
    const change = currentValue - mean;
    const zScore = stdDev === 0 ? 0 : change / stdDev;

    // Determine if this is a spike or drop
    const isDrop = zScore < 0;

    const exceedsAbsolute =
      (!isDrop || this.options.absoluteBelowMean) &&
      currentValue >= Math.min(this.config.warningThreshold, this.config.criticalThreshold);

    if (currentValue < this.options.minValue && !exceedsAbsolute) {
      this.consecutiveCounts.delete(this.metricType);
      return null;
    }
    const countsAsDrop = isDrop && this.config.detectDrops;

    // Skip drops if not configured to detect them
    if (isDrop && !countsAsDrop && !exceedsAbsolute) {
      if (this.options.absoluteBelowMean || !this.clearsNoiseFloors(change, mean)) {
        this.consecutiveCounts.delete(this.metricType);
      }
      return null;
    }

    const absZScore =
      (isDrop && !countsAsDrop) || !this.clearsNoiseFloors(change, mean) ? 0 : Math.abs(zScore);

    // Check Z-score thresholds
    let zSeverity: AnomalySeverity | null = null;
    let zThreshold = 0;
    if (this.options.zScoreCritical && absZScore >= this.config.criticalZScore) {
      zSeverity = AnomalySeverity.CRITICAL;
      zThreshold = this.config.criticalZScore;
    } else if (absZScore >= this.config.warningZScore) {
      zSeverity = AnomalySeverity.WARNING;
      zThreshold = this.config.warningZScore;
    }

    if (inCooldown && zSeverity === null) {
      this.consecutiveCounts.delete(this.metricType);
      return null;
    }

    let absSeverity: AnomalySeverity | null = null;
    let absThreshold = 0;
    if (currentValue >= this.config.criticalThreshold) {
      absSeverity = AnomalySeverity.CRITICAL;
      absThreshold = this.config.criticalThreshold;
    } else if (currentValue >= this.config.warningThreshold) {
      absSeverity = AnomalySeverity.WARNING;
      absThreshold = this.config.warningThreshold;
    }

    const byThreshold =
      absSeverity !== null &&
      (this.options.thresholdSetsSeverity ||
        zSeverity === null ||
        absSeverity === AnomalySeverity.CRITICAL ||
        zSeverity === AnomalySeverity.WARNING);
    const severity = byThreshold ? absSeverity : zSeverity;
    const threshold = byThreshold ? absThreshold : zThreshold;

    if (!severity) {
      // Reset consecutive counter
      this.consecutiveCounts.delete(this.metricType);
      return null;
    }

    // Check consecutive requirements
    const counter = this.consecutiveCounts.get(this.metricType);
    if (counter) {
      counter.count++;
      counter.lastValue = currentValue;
      counter.lastTimestamp = timestamp;
    } else {
      this.consecutiveCounts.set(this.metricType, {
        count: 1,
        lastValue: currentValue,
        lastTimestamp: timestamp,
      });
    }

    const currentCounter = this.consecutiveCounts.get(this.metricType)!;
    if (currentCounter.count < this.config.consecutiveRequired) {
      return null; // Not enough consecutive samples
    }

    // Create anomaly event
    this.lastAlertTime.set(this.metricType, timestamp);
    this.cooldownWaived = false;
    this.pendingStep = null;
    this.consecutiveCounts.delete(this.metricType); // Reset after alert
    const direction = zScore < 0 ? -1 : 1;
    if (this.levelShift?.direction !== direction) {
      this.levelShift = { direction, count: 0, sum: 0, sumSquares: 0, rejected: new Set(), baseline: mean, alertValue: currentValue };
    }

    const anomalyType = countsAsDrop && !byThreshold ? AnomalyType.DROP : AnomalyType.SPIKE;
    const message = this.generateMessage(
      anomalyType,
      byThreshold,
      severity,
      currentValue,
      mean,
      zScore,
      threshold,
    );

    return {
      id: randomUUID(),
      timestamp,
      metricType: this.metricType,
      anomalyType,
      severity,
      value: currentValue,
      baseline: mean,
      stdDev,
      zScore,
      threshold,
      message,
      resolved: false,
    };
  }

  private trackLevelShift(buffer: MetricBuffer, currentValue: number): void {
    if (this.pendingStep) {
      if (this.movesBeyondLevel(this.pendingStep, currentValue)) {
        this.holdLatest(buffer, this.pendingStep);
        return;
      }
      this.cooldownWaived = false;
      this.consecutiveCounts.delete(this.metricType);
      this.levelShift = this.pendingStep;
      this.pendingStep = null;
    }
    const shift = this.levelShift;
    if (!shift || this.config.levelShiftSamples <= 0) return;
    const mean = buffer.getMean();
    const stdDev = Math.max(buffer.getStdDev(), this.config.minStdDev);
    const change = currentValue - mean;
    const zScore = stdDev === 0 ? 0 : change / stdDev;
    const holds =
      Math.sign(zScore) === shift.direction &&
      Math.abs(zScore) >= this.config.warningZScore &&
      this.clearsNoiseFloors(change, mean);
    if (!holds) {
      this.levelShift = null;
      return;
    }
    if (this.movesBeyondLevel(shift, currentValue)) {
      this.cooldownWaived = true;
      this.holdLatest(buffer, shift);
      this.pendingStep = shift;
      this.levelShift = null;
      return;
    }
    shift.count++;
    shift.sum += currentValue;
    shift.sumSquares += currentValue * currentValue;
    if (shift.count >= this.config.levelShiftSamples) {
      buffer.keepLatest(this.config.levelShiftSamples, shift.rejected);
      this.cooldownWaived = true;
      this.levelShift = null;
    }
  }

  private holdLatest(buffer: MetricBuffer, shift: LevelShift): void {
    const samples = buffer.getSamples();
    const latest = samples.at(-1);
    if (latest) shift.rejected.add(latest);
    if (shift.rejected.size <= samples.length) return;
    const live = new Set(samples);
    for (const sample of shift.rejected) {
      if (!live.has(sample)) shift.rejected.delete(sample);
    }
  }

  private movesBeyondLevel(shift: LevelShift, currentValue: number): boolean {
    return this.stepsFromLevel(shift, currentValue) || this.leavesLevelSpread(shift, currentValue);
  }

  private stepsFromLevel(shift: LevelShift, currentValue: number): boolean {
    const level = shift.count > 0 ? shift.sum / shift.count : shift.alertValue;
    const change = currentValue - level;
    if (Math.sign(change) !== shift.direction || !this.clearsNoiseFloors(change, level)) return false;
    return this.hasNoiseFloors() || Math.abs(change) >= Math.abs(level - shift.baseline);
  }

  private hasNoiseFloors(): boolean {
    return this.config.minAbsoluteChange > 0 || this.config.minRelativeChange > 0;
  }

  private leavesLevelSpread(shift: LevelShift, currentValue: number): boolean {
    if (shift.count < MIN_LEVEL_SAMPLES) return false;
    const level = shift.sum / shift.count;
    const variance = Math.max(shift.sumSquares / shift.count - level * level, 0);
    const spread = Math.max(Math.sqrt(variance), this.config.minStdDev);
    const change = currentValue - level;
    if (Math.sign(change) !== shift.direction || !this.clearsNoiseFloors(change, level)) return false;
    return spread === 0 || Math.abs(change) / spread >= this.config.warningZScore;
  }

  private clearsNoiseFloors(change: number, mean: number): boolean {
    const size = Math.abs(change);
    if (size < this.config.minAbsoluteChange) return false;
    return size / Math.abs(mean) >= this.config.minRelativeChange;
  }

  private generateMessage(
    type: AnomalyType,
    byThreshold: boolean,
    severity: AnomalySeverity,
    value: number,
    baseline: number,
    zScore: number,
    threshold: number,
  ): string {
    if (byThreshold) {
      return (
        `${severity.toUpperCase()}: ${this.metricType} above threshold. ` +
        `Value: ${this.formatBoundary(value)}${this.unit()}, ` +
        `Threshold: ${this.formatBoundary(threshold)}${this.unit()} ` +
        `(Baseline: ${this.formatValue(baseline)}${this.unit()}, Z-score: ${zScore.toFixed(2)})`
      );
    }
    const typeStr = type === AnomalyType.SPIKE ? 'spike' : 'drop';

    return (
      `${severity.toUpperCase()}: ${this.metricType} ${typeStr} detected. ` +
      `Value: ${this.formatValue(value)}${this.unit()}, ` +
      `Baseline: ${this.formatValue(baseline)}${this.unit()} ` +
      `(${this.describeChange(value, baseline)}, Z-score: ${zScore.toFixed(2)})`
    );
  }

  private describeChange(value: number, baseline: number): string {
    if (baseline === 0) {
      return 'above a zero baseline';
    }
    const change = Math.abs(((value - baseline) / baseline) * 100).toFixed(1);
    return `${change}% ${value < baseline ? 'below' : 'above'} normal`;
  }

  private formatBoundary(value: number): string {
    return String(Number(value.toPrecision(12)));
  }

  private unit(): string {
    if (this.metricType === MetricType.CPU_UTILIZATION) return '%';
    return COUNTER_RATE_METRICS.has(this.metricType) ? '/s' : '';
  }

  private formatValue(value: number): string {
    if (this.metricType === MetricType.MEMORY_USED) {
      // Format bytes
      if (value >= 1e9) return `${(value / 1e9).toFixed(2)} GB`;
      if (value >= 1e6) return `${(value / 1e6).toFixed(2)} MB`;
      if (value >= 1e3) return `${(value / 1e3).toFixed(2)} KB`;
      return `${value} B`;
    }

    if (this.metricType === MetricType.FRAGMENTATION_RATIO) {
      return value.toFixed(2);
    }

    if (this.metricType === MetricType.CPU_UTILIZATION) {
      return value.toFixed(1);
    }

    if (value >= 1e6) return `${(value / 1e6).toFixed(2)}M`;
    if (value >= 1e3) return `${(value / 1e3).toFixed(2)}K`;

    if (value < 10) {
      return String(Number(value.toFixed(2)));
    }

    return value.toFixed(0);
  }

  getConfig(): Required<SpikeDetectorConfig> {
    return { ...this.config };
  }

  /**
   * Hot-reloads detector thresholds without resetting the circular buffer.
   * Callers pass a fully-resolved config (produced via
   * `toSpikeDetectorConfig(resolveDetectorConfig(...))`), so this method
   * requires the `Required<>` variant — that keeps `DETECTOR_DEFAULTS` in
   * `apps/api/src/anomaly/anomaly.types.ts` as the single source of truth for
   * defaults. `detectDrops` is fixed at construction and is never changed by a
   * hot reload: the API does not expose it, so the incoming value is ignored.
   */
  updateConfig(config: Required<SpikeDetectorConfig>): void {
    this.config = { ...config, detectDrops: this.config.detectDrops };
  }
}
