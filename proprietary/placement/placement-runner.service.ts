import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { hostname } from 'os';
import { monitorEventLoopDelay, type IntervalHistogram } from 'perf_hooks';
import type { StoragePort } from '@app/common/interfaces/storage-port.interface';
import { ActivityService } from '@app/activity/activity.service';
import { LicenseService } from '@proprietary/licenses/license.service';
import { AnomalyService } from '../anomaly-detection/anomaly.service';
import { REBALANCE_FOLLOW_MS } from '../anomaly-detection/slot-rebalance-run';
import { PlacementRunner } from './placement-runner';
import { PLACEMENT_GUARD_PING_MS } from './placement-guard';
import { PLACEMENT_PROPOSE_EVERY_MS } from './placement-proposer';

@Injectable()
export class PlacementRunnerService
  extends PlacementRunner
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(PlacementRunnerService.name);
  private timer: NodeJS.Timeout | null = null;
  private guardTimer: NodeJS.Timeout | null = null;
  private proposeTimer: NodeJS.Timeout | null = null;
  private readonly loopDelay: IntervalHistogram = monitorEventLoopDelay({ resolution: 20 });

  constructor(
    @Inject('STORAGE_CLIENT') storage: StoragePort,
    private readonly anomaly: AnomalyService,
    activity: ActivityService,
    @Optional() license?: LicenseService,
  ) {
    super({
      store: storage,
      port: anomaly,
      warn: (message) => this.logger.warn(message),
      audit: (input) => void activity.record(input),
      loopDelayMs: () => this.readLoopDelay(),
      monitorId: license ? `${license.getInstanceId()}:${hostname()}` : undefined,
    });
  }

  private async readLoopDelay(): Promise<number> {
    await new Promise((resolve) => setTimeout(resolve, 1));
    const maxMs = this.loopDelay.max / 1e6;
    this.loopDelay.reset();
    return maxMs;
  }

  async onModuleInit(): Promise<void> {
    this.anomaly.setSlotMoveFollower(this);
    await this.recover();
    this.loopDelay.enable();
    this.timer = setInterval(() => void this.tick(), REBALANCE_FOLLOW_MS);
    this.timer.unref?.();
    this.guardTimer = setInterval(() => void this.guard(), PLACEMENT_GUARD_PING_MS);
    this.guardTimer.unref?.();
    this.proposeTimer = setInterval(() => void this.propose(), PLACEMENT_PROPOSE_EVERY_MS);
    this.proposeTimer.unref?.();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.guardTimer) clearInterval(this.guardTimer);
    if (this.proposeTimer) clearInterval(this.proposeTimer);
    this.loopDelay.disable();
    this.timer = null;
    this.guardTimer = null;
    this.proposeTimer = null;
    this.anomaly.setSlotMoveFollower(null);
    await this.stop();
  }
}
