import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import {
  ACTION_APPROVED_TTL_MS,
  ACTION_RUNNING_STALE_MS,
  actionNodeMayHaveChanged,
  type Action,
  type ActionGateResult,
  type ActionNodeResult,
  type ActionPatch,
  type ActionResult,
} from '@betterdb/shared';
import type { StoragePort } from '@app/common/interfaces/storage-port.interface';
import { ActivityService } from '@app/activity/activity.service';
import { SYSTEM_ACTIONS_ACTOR } from './action-actor';
import { ACTION_SENDING_NOTE, type ActionKindHandler } from './action-kind';
import { ACTION_RECOVERED_UNSENT } from './actions-auto';
import { ActionsService } from './actions.service';

export const ACTION_RUN_EVERY_MS = 5_000;
export const ACTION_FREE_LOCKS_EVERY_MS = 60_000;
export const ACTION_MESSAGE_MAX = 500;
export const ACTION_RUN_READ_LIMIT = 200;
export const ACTION_END_ATTEMPTS = 3;
export const ACTION_END_RETRY_MS = 500;
// How long a stopping API waits for the action it is running. Inside docker stop's 10 s
// and Kubernetes' 30 s grace periods; a run still going after it is left to recovery.
export const ACTION_SHUTDOWN_WAIT_MS = 8_000;

// Waits for a pass in flight, at most ACTION_SHUTDOWN_WAIT_MS; true when the wait ran out.
export async function waitForShutdown(ticking: Promise<void> | null): Promise<boolean> {
  if (!ticking) return false;
  let timer: NodeJS.Timeout | undefined;
  const timedOut = await Promise.race([
    ticking.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), ACTION_SHUTDOWN_WAIT_MS);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  return timedOut;
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, ACTION_MESSAGE_MAX);
}

function lastProgressOf(action: Action): number {
  return Math.max(action.startedAt ?? 0, ...(action.result?.nodes ?? []).map((node) => node.at));
}

function sameBlockers(last: ActionGateResult | undefined, gate: ActionGateResult): boolean {
  return (
    last !== undefined &&
    !last.allowed &&
    JSON.stringify(last.blockers) === JSON.stringify(gate.blockers)
  );
}

type Sent = 'yes' | 'unsure' | 'no';

// A node result written after its command returned proves the command went out: a node that
// is done, one whose command got no answer, or one that failed after its value changed or
// could not be read back. A skipped node was sent nothing. The note written before a command
// only says it was about to go: the process may have died first.
function sentOf(action: Action): Sent {
  const nodes = action.result?.nodes ?? [];
  const proven = nodes.some(
    (node) =>
      node.status === 'done' ||
      (node.status === 'maybe_sent' && node.message !== ACTION_SENDING_NOTE) ||
      (node.status === 'failed' && actionNodeMayHaveChanged(node)),
  );
  if (proven) return 'yes';
  return nodes.some((node) => node.status === 'maybe_sent') ? 'unsure' : 'no';
}

function recoveryMessage(inPlace: boolean | null, sent: Sent): string {
  if (sent === 'no') return ACTION_RECOVERED_UNSENT;
  if (sent === 'unsure' && inPlace === true) {
    return 'Interrupted by a restart while the command was going out. The change is in place, but it is not recorded whether this command did it.';
  }
  if (inPlace === true) return 'Finished after a restart; the change is in place.';
  if (inPlace === false) return 'Interrupted by a restart; the change is not fully in place.';
  return 'Interrupted by a restart; could not confirm whether the change is in place.';
}

function endMessage(result: ActionResult): string {
  if (result.verified) return 'Done and verified.';
  const failed = result.nodes.find((node) => node.status !== 'done' && node.status !== 'skipped');
  if (failed)
    return `${failed.address}: ${failed.message ?? failed.status}`.slice(0, ACTION_MESSAGE_MAX);
  return 'The change could not be verified.';
}

@Injectable()
export class ActionRunnerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ActionRunnerService.name);
  private timer: NodeJS.Timeout | null = null;
  private ticking: Promise<void> | null = null;
  private freedAt = 0;
  private stopping = false;
  private runningId: string | null = null;
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  constructor(
    @Inject('STORAGE_CLIENT') private readonly storage: StoragePort,
    private readonly actions: ActionsService,
    @Optional() private readonly activity?: ActivityService,
  ) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test') return;
    this.timer = setInterval(() => void this.tick(), ACTION_RUN_EVERY_MS);
    this.timer.unref?.();
  }

  // Starts nothing more and waits, bounded, for the run in flight to end and be stored, as
  // the placement runner's stop() does; a run still going after that is left to recovery.
  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const timedOut = await waitForShutdown(this.ticking);
    if (timedOut && this.runningId) {
      this.logger.warn(
        `Stopping while action ${this.runningId} still runs; recovery ends it after the restart.`,
      );
    }
  }

  tick(now: number = Date.now()): Promise<void> {
    if (this.ticking) return this.ticking;
    if (this.stopping) return Promise.resolve();
    const ticking = this.tickOnce(now)
      .catch((err: unknown) => this.logger.warn(`Action runner tick failed: ${errorText(err)}`))
      .finally(() => {
        this.ticking = null;
      });
    this.ticking = ticking;
    return ticking;
  }

  private async tickOnce(now: number): Promise<void> {
    if (now - this.freedAt >= ACTION_FREE_LOCKS_EVERY_MS) {
      this.freedAt = now;
      await this.storage.freeOrphanedActionLocks().catch((err: unknown) => {
        this.logger.warn(`Could not free orphaned action locks: ${errorText(err)}`);
      });
    }
    const open: Action[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.storage.listActions(null, {
        states: ['approved', 'running'],
        limit: ACTION_RUN_READ_LIMIT,
        cursor,
      });
      open.push(...page.items);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    // Recovery after a restart is the new process's job.
    for (const action of this.stopping ? [] : open) {
      if (action.state !== 'running' || lastProgressOf(action) >= now - ACTION_RUNNING_STALE_MS) {
        continue;
      }
      // One action that cannot be handled must not keep the tick from the others.
      await this.recover(action).catch((err: unknown) =>
        this.logger.warn(`Could not recover action ${action.id}: ${errorText(err)}`),
      );
    }
    const approved = open
      .filter((action) => action.state === 'approved')
      .sort((a, b) => (a.approvedAt ?? a.createdAt) - (b.approvedAt ?? b.createdAt));
    for (const action of approved) {
      if (this.stopping) return;
      const ran = await this.tryRun(action, now).catch((err: unknown) => {
        this.logger.warn(`Could not run action ${action.id}: ${errorText(err)}`);
        return false;
      });
      if (ran) return;
    }
  }

  private async recover(action: Action): Promise<void> {
    const handler = this.actions.handler(action.kind);
    const inPlace = handler ? await handler.inPlace(action).catch((): null => null) : null;
    // The check above takes time. A runner that was only slow may have noted progress since;
    // its run is alive, so it is left alone.
    const current = await this.storage.getAction(action.id);
    if (
      !current ||
      current.state !== 'running' ||
      lastProgressOf(current) !== lastProgressOf(action)
    ) {
      return;
    }
    const sent = sentOf(action);
    const ended = await this.storage.transitionAction(action.id, ['running'], {
      state: inPlace === true && sent === 'yes' ? 'succeeded' : 'failed',
      message: recoveryMessage(inPlace, sent),
    });
    if (ended) await this.recordEnd(ended);
  }

  private async tryRun(action: Action, now: number): Promise<boolean> {
    const handler = this.actions.handler(action.kind);
    if (!handler) return false;
    // Setting a kind to Observe expires its approved actions, but an approval that was being
    // written at that moment can slip past that sweep. Nothing starts in Observe; reverts do.
    if (
      action.revertOf === null &&
      (await this.actions.storedMode(action.connectionId, handler.kind)) === 'observe'
    ) {
      const expired = await this.storage.transitionAction(action.id, ['approved'], {
        state: 'expired',
        message: 'The mode was set to Observe.',
      });
      if (expired) await this.recordEnd(expired);
      return false;
    }
    // An action Auto approved runs only while that grant holds.
    if (action.startedBy === 'auto' && !(await this.actions.autoGrantHolds(action, handler))) {
      const expired = await this.storage.transitionAction(action.id, ['approved'], {
        state: 'expired',
        message: 'Auto was turned off for this kind before it started.',
      });
      if (expired) await this.recordEnd(expired);
      return false;
    }
    const gate = await this.actions.gateFor(action, handler, { ignoreMode: true });
    const gateDecisions = [...action.gateDecisions, gate];
    if (!gate.allowed) {
      const stale = gate.blockers.find((blocker) => blocker.kind === 'stale');
      if (stale) {
        const expired = await this.storage.transitionAction(action.id, ['approved'], {
          state: 'expired',
          gateDecisions,
          message: stale.detail,
        });
        if (expired) await this.recordEnd(expired);
      } else if ((action.approvedAt ?? action.createdAt) < now - ACTION_APPROVED_TTL_MS) {
        const blocked = await this.storage.transitionAction(action.id, ['approved'], {
          state: 'blocked',
          gateDecisions,
          message: gate.blockers[0]?.detail ?? 'It stayed blocked until it timed out.',
        });
        if (blocked) await this.recordEnd(blocked);
      } else if (!sameBlockers(action.gateDecisions[action.gateDecisions.length - 1], gate)) {
        await this.storage.transitionAction(action.id, ['approved'], {
          state: 'approved',
          gateDecisions,
        });
      }
      return false;
    }
    // The gate read the cluster for a while: the grant is read again right before the start.
    if (action.startedBy === 'auto' && !(await this.actions.autoGrantHolds(action, handler))) {
      const expired = await this.storage.transitionAction(action.id, ['approved'], {
        state: 'expired',
        gateDecisions,
        message: 'Auto was turned off for this kind before it started.',
      });
      if (expired) await this.recordEnd(expired);
      return false;
    }
    // Stopping before the start keeps the action approved; the restarted runner gates and runs it.
    if (this.stopping) return false;
    const started = await this.storage.transitionAction(action.id, ['approved'], {
      state: 'running',
      startedAt: Date.now(),
      gateDecisions,
    });
    if (!started) return false;
    this.runningId = started.id;
    try {
      await this.run(started, handler);
    } finally {
      this.runningId = null;
    }
    return true;
  }

  private async run(started: Action, handler: ActionKindHandler): Promise<void> {
    this.record(started, 'action.start', {});
    const notes: ActionNodeResult[] = [];
    const context = {
      now: () => Date.now(),
      stopping: () => this.stopping,
      note: async (result: ActionNodeResult) => {
        const at = notes.findIndex((each) => each.nodeId === result.nodeId);
        if (at === -1) notes.push(result);
        else notes[at] = result;
        const kept = await this.storage.transitionAction(started.id, ['running'], {
          state: 'running',
          result: { nodes: [...notes], verified: false, warnings: [] },
        });
        if (!kept)
          throw new Error('The action is no longer running; stopped before the next node.');
      },
    };
    let patch: ActionPatch;
    try {
      const result = await handler.execute(started, context);
      patch = {
        state: result.verified ? 'succeeded' : 'failed',
        result,
        message: endMessage(result),
      };
    } catch (err) {
      patch = {
        state: 'failed',
        result: { nodes: notes, verified: false, warnings: [] },
        message: errorText(err),
      };
    }
    const ended = await this.end(started.id, patch);
    if (ended) await this.recordEnd(ended);
  }

  // A storage error here must not turn a finished run into a failed one, so the write is
  // tried again; if it keeps failing the action stays running and recovery ends it.
  private async end(id: string, patch: ActionPatch): Promise<Action | null> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.storage.transitionAction(id, ['running'], patch);
      } catch (err) {
        if (attempt >= ACTION_END_ATTEMPTS) {
          this.logger.warn(
            `Could not store the end of action ${id} (${errorText(err)}); recovery will end it.`,
          );
          return null;
        }
        await this.sleep(ACTION_END_RETRY_MS);
      }
    }
  }

  private async recordEnd(action: Action): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this.actions.revertEnded(action);
        break;
      } catch (err) {
        if (attempt >= ACTION_END_ATTEMPTS) {
          // The next revert request for the original finds this revert and links it then.
          this.logger.warn(
            `Could not mark the action ${action.revertOf} reverted: ${errorText(err)}`,
          );
          break;
        }
        await this.sleep(ACTION_END_RETRY_MS);
      }
    }
    this.record(action, 'action.end', { state: action.state, message: action.message });
    const handler = this.actions.handler(action.kind);
    if (action.startedBy === 'auto' && handler) {
      await this.actions
        .checkAuto(action.connectionId, handler, Date.now())
        .catch((err: unknown) =>
          this.logger.warn(`Could not check Auto for ${action.kind}: ${errorText(err)}`),
        );
    }
  }

  private record(action: Action, name: string, details: Record<string, unknown>): void {
    if (!this.activity) return;
    this.activity
      .record({
        actor: SYSTEM_ACTIONS_ACTOR,
        action: name,
        statusCode: 200,
        ip: '',
        connectionId: action.connectionId,
        targetType: 'action',
        targetId: action.id,
        details: { kind: action.kind, ...details },
      })
      .catch((err: unknown) => this.logger.warn(`Could not record ${name}: ${errorText(err)}`));
  }
}
