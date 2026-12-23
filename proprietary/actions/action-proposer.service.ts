import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { ACTION_PROPOSAL_TTL_MS, type Action } from '@betterdb/shared';
import type { StoragePort } from '@app/common/interfaces/storage-port.interface';
import { ConnectionRegistry } from '@app/connections/connection-registry.service';
import { Feature } from '@proprietary/licenses';
import type { ActionDraft, ActionKindHandler } from './action-kind';
import { waitForShutdown } from './action-runner.service';
import { ACTION_IGNORED_MESSAGE, ActionsService, newAction } from './actions.service';
import { listAllActions } from './list-all-actions';

export const ACTION_PROPOSE_EVERY_MS = 60_000;
export const ACTION_REJECTION_MEMORY_MS = 7 * 24 * 60 * 60_000;

export interface LiveConnections {
  list(): Array<{ id: string; isConnected: boolean }>;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

@Injectable()
export class ActionProposerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ActionProposerService.name);
  private timer: NodeJS.Timeout | null = null;
  private ticking: Promise<void> | null = null;
  private stopping = false;

  constructor(
    @Inject('STORAGE_CLIENT') private readonly storage: StoragePort,
    private readonly actions: ActionsService,
    @Inject(ConnectionRegistry) private readonly connections: LiveConnections,
  ) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test') return;
    this.timer = setInterval(() => void this.tick(), ACTION_PROPOSE_EVERY_MS);
    this.timer.unref?.();
  }

  // Starts no pass and no Auto approval once stopping, and waits, bounded, for the pass in
  // flight so its storage calls do not meet a closing pool.
  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (await waitForShutdown(this.ticking)) {
      this.logger.warn('Stopping while a proposal pass still runs.');
    }
  }

  tick(now: number = Date.now()): Promise<void> {
    if (this.ticking) return this.ticking;
    if (this.stopping) return Promise.resolve();
    const ticking = this.tickOnce(now)
      .catch((err: unknown) => this.logger.warn(`Action proposer tick failed: ${errorText(err)}`))
      .finally(() => {
        this.ticking = null;
      });
    this.ticking = ticking;
    return ticking;
  }

  private async tickOnce(now: number): Promise<void> {
    if (!this.actions.hasFeature(Feature.ANOMALY_DETECTION)) return;
    const seeds = this.connections
      .list()
      .filter((connection) => connection.isConnected)
      .map((connection) => connection.id)
      .filter((id) => this.actions.seedOf(id) === id);
    for (const connectionId of seeds) {
      for (const handler of this.actions.handlerList()) {
        if (this.stopping) return;
        try {
          await this.proposeFor(connectionId, handler, now);
        } catch (err) {
          this.logger.warn(
            `Could not propose ${handler.kind} actions for ${connectionId}: ${errorText(err)}`,
          );
        }
      }
    }
  }

  private async proposeFor(connectionId: string, handler: ActionKindHandler, now: number) {
    // Auto starts nothing in a pass whose breaker check failed: a drop it could not store
    // must not let a third action through.
    let autoChecked = true;
    await this.actions.checkAuto(connectionId, handler, now).catch((err: unknown) => {
      autoChecked = false;
      this.logger.warn(
        `Could not check Auto for ${handler.kind} on ${connectionId}: ${errorText(err)}`,
      );
    });
    const { effective, record } = await this.actions.effectiveMode(connectionId, handler);
    const proposed = await this.proposedOf(connectionId, handler);
    if (effective !== 'observe') {
      let drafts: ActionDraft[] | null = null;
      try {
        drafts = await handler.discover(connectionId);
      } catch (err) {
        this.logger.warn(
          `Could not look for ${handler.kind} problems on ${connectionId}: ${errorText(err)}`,
        );
      }
      if (drafts) {
        // Nothing found means nothing to hold back, so the history is not read.
        const rejected =
          drafts.length > 0 ? await this.recentlyRejected(connectionId, handler, now) : [];
        for (const draft of drafts) {
          if (
            rejected.some((each) =>
              handler.rejectionCovers
                ? handler.rejectionCovers(each, draft)
                : each.findingKey === draft.findingKey || handler.replaces?.(each, draft) === true,
            )
          ) {
            continue;
          }
          const candidate = newAction(connectionId, handler.kind, draft, effective, now);
          if (
            !proposed.some((old) => old.findingKey === draft.findingKey) &&
            (await this.alreadyGone(handler, candidate))
          ) {
            continue;
          }
          for (const old of proposed) {
            if (old.findingKey === draft.findingKey || !handler.replaces?.(old, draft)) continue;
            await this.storage.transitionAction(old.id, ['proposed'], {
              state: 'expired',
              message: 'A newer proposal for the same problem replaces this one.',
            });
          }
          await this.storage.createActionIfNoneOpen(candidate);
        }
        const present = new Set(drafts.map((draft) => draft.findingKey));
        for (const action of proposed) {
          if (action.revertOf !== null || present.has(action.findingKey)) continue;
          const blockers = await handler.validate(action).catch(() => null);
          if (!blockers?.some((blocker) => blocker.kind === 'stale')) continue;
          await this.storage.transitionAction(action.id, ['proposed'], {
            state: 'expired',
            message: 'The problem is no longer present.',
          });
        }
      }
    }
    for (const action of proposed) {
      if (action.expiresAt > now) continue;
      await this.storage.transitionAction(action.id, ['proposed'], {
        state: 'expired',
        message: 'Nobody decided in time.',
      });
    }
    // Auto approves nothing while the process is going away.
    if (this.stopping) return;
    if (autoChecked && effective === 'auto' && record.autoOptIn) {
      await this.autoStart(connectionId, handler, record.autoOptIn.at, now);
    }
  }

  // Auto starts the oldest proposal it may, at most one a pass; the pace holds the rest, which
  // an admin can still approve.
  private async autoStart(
    connectionId: string,
    handler: ActionKindHandler,
    optInAt: number,
    now: number,
  ): Promise<void> {
    // One read of the pace for the pass: a cluster-wide hold holds every proposal.
    if ((await this.actions.autoPace(connectionId, now)) !== null) return;
    const proposed = (await this.proposedOf(connectionId, handler)).sort(
      (a, b) => a.createdAt - b.createdAt,
    );
    for (const action of proposed) {
      if ((await this.actions.autoStart(action, handler, optInAt, now)) !== 'held') return;
    }
  }

  // discover reads what the detectors last saw; a fresh check keeps a problem that was
  // just fixed from being proposed again.
  private async alreadyGone(handler: ActionKindHandler, candidate: Action): Promise<boolean> {
    const blockers = await handler.validate(candidate).catch(() => null);
    return blockers?.some((blocker) => blocker.kind === 'stale') === true;
  }

  private async proposedOf(connectionId: string, handler: ActionKindHandler): Promise<Action[]> {
    const page = await this.storage.listActions(connectionId, {
      states: ['proposed'],
      kinds: [handler.kind],
      limit: 200,
    });
    return page.items;
  }

  private async recentlyRejected(
    connectionId: string,
    handler: ActionKindHandler,
    now: number,
  ): Promise<Action[]> {
    const items = await listAllActions(this.storage, connectionId, {
      states: ['rejected'],
      kinds: [handler.kind],
      createdFrom: now - ACTION_REJECTION_MEMORY_MS - ACTION_PROPOSAL_TTL_MS,
    });
    const rejected = items.filter(
      (action) =>
        action.message !== ACTION_IGNORED_MESSAGE &&
        (action.endedAt ?? action.createdAt) >= now - ACTION_REJECTION_MEMORY_MS,
    );
    return [...rejected, ...(await this.recentlyReverted(connectionId, handler, now))];
  }

  // A change that was undone counts as rejected from when its revert ended.
  private async recentlyReverted(
    connectionId: string,
    handler: ActionKindHandler,
    now: number,
  ): Promise<Action[]> {
    const items = await listAllActions(this.storage, connectionId, {
      states: ['succeeded'],
      kinds: [handler.kind],
      createdFrom: now - ACTION_REJECTION_MEMORY_MS - ACTION_PROPOSAL_TTL_MS,
    });
    const originals = await Promise.all(
      items
        .filter(
          (action) =>
            action.revertOf !== null &&
            (action.endedAt ?? action.createdAt) >= now - ACTION_REJECTION_MEMORY_MS,
        )
        .map((revert) => this.storage.getAction(revert.revertOf as string)),
    );
    return originals.filter((action): action is Action => action !== null);
  }
}
