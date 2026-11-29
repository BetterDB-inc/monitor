import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { StoragePort } from '@app/common/interfaces/storage-port.interface';
import { AnomalyService } from '../anomaly-detection/anomaly.service';
import { REBALANCE_FOLLOW_MS } from '../anomaly-detection/slot-rebalance-run';
import { PlacementRunner } from './placement-runner';

@Injectable()
export class PlacementRunnerService
  extends PlacementRunner
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(PlacementRunnerService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    @Inject('STORAGE_CLIENT') storage: StoragePort,
    private readonly anomaly: AnomalyService,
  ) {
    super({
      store: storage,
      port: anomaly,
      warn: (message) => this.logger.warn(message),
    });
  }

  async onModuleInit(): Promise<void> {
    this.anomaly.setSlotMoveFollower(this);
    await this.recover();
    this.timer = setInterval(() => void this.tick(), REBALANCE_FOLLOW_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.anomaly.setSlotMoveFollower(null);
  }
}
