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
import { PlacementRunner, type LoopDelayReader } from './placement-runner';
import { PLACEMENT_GUARD_PING_MS } from './placement-guard';
import { PLACEMENT_PROPOSE_EVERY_MS } from './placement-proposer';

const LOOP_DELAY_RESOLUTION_MS = 20;
const LOOP_DELAY_READERS: readonly LoopDelayReader[] = ['guard', 'verify'];

@Injectable()
export class PlacementRunnerService
  extends PlacementRunner
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(PlacementRunnerService.name);
  private live = false;
  private timer: NodeJS.Timeout | null = null;
  private guardTimer: NodeJS.Timeout | null = null;
  private proposeTimer: NodeJS.Timeout | null = null;
  private verifying = false;
  private timing = false;
  private readonly lagUnread: Record<LoopDelayReader, number> = { guard: 0, verify: 0 };
  private readonly loopDelay: IntervalHistogram = monitorEventLoopDelay({
    resolution: LOOP_DELAY_RESOLUTION_MS,
  });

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
      debug: (message) => this.logger.debug(message),
      audit: (input) => void activity.record(input),
      loopDelayMs: (reader) => this.readLoopDelay(reader),
      monitorId: license ? `${license.getInstanceId()}:${hostname()}` : undefined,
      onGuarded: (guarded) => this.followGuarded(guarded),
      onVerifying: (verifying) => this.followVerifying(verifying),
    });
  }

  private followGuarded(guarded: boolean): void {
    if (guarded && !this.guardTimer && this.live) {
      this.foldLoopDelay();
      this.lagUnread.guard = 0;
      this.guardTimer = setInterval(() => void this.guard(), PLACEMENT_GUARD_PING_MS);
      this.guardTimer.unref?.();
      this.timeLoop();
      return;
    }
    if (!guarded && this.guardTimer) this.stopGuard();
  }

  private followVerifying(verifying: boolean): void {
    this.verifying = verifying;
    this.timeLoop();
  }

  private timeLoop(): void {
    const on = this.live && (this.guardTimer !== null || this.verifying);
    if (on === this.timing) return;
    this.timing = on;
    if (on) this.loopDelay.enable();
    else this.loopDelay.disable();
  }

  private stopGuard(): void {
    if (!this.guardTimer) return;
    clearInterval(this.guardTimer);
    this.guardTimer = null;
    this.timeLoop();
    void this.guard();
  }

  private foldLoopDelay(): void {
    const maxMs = Math.max(0, this.loopDelay.max / 1e6 - LOOP_DELAY_RESOLUTION_MS);
    this.loopDelay.reset();
    for (const each of LOOP_DELAY_READERS) {
      this.lagUnread[each] = Math.max(this.lagUnread[each], maxMs);
    }
  }

  private async readLoopDelay(reader: LoopDelayReader): Promise<number> {
    await new Promise((resolve) => setTimeout(resolve, 1));
    this.foldLoopDelay();
    const lag = this.lagUnread[reader];
    this.lagUnread[reader] = 0;
    return lag;
  }

  async onModuleInit(): Promise<void> {
    this.live = true;
    this.timeLoop();
    this.anomaly.setSlotMoveFollower(this);
    await this.recover();
    this.timer = setInterval(() => void this.tick(), REBALANCE_FOLLOW_MS);
    this.timer.unref?.();
    this.proposeTimer = setInterval(() => void this.propose(), PLACEMENT_PROPOSE_EVERY_MS);
    this.proposeTimer.unref?.();
  }

  async onModuleDestroy(): Promise<void> {
    this.live = false;
    if (this.timer) clearInterval(this.timer);
    if (this.proposeTimer) clearInterval(this.proposeTimer);
    this.timer = null;
    if (this.guardTimer) clearInterval(this.guardTimer);
    this.guardTimer = null;
    this.proposeTimer = null;
    this.timeLoop();
    this.anomaly.setSlotMoveFollower(null);
    await this.stop();
  }
}
