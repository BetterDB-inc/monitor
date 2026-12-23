import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import {
  DeliveryStatus,
  MAX_MAINTENANCE_WINDOW_MS,
  MAX_OPEN_MAINTENANCE_WINDOWS,
  maintenanceWindowCovers,
  maintenanceWindowEffectiveEnd,
  maintenanceWindowState,
  lifecycleSubject,
  openingEventFor,
  WEBHOOK_RESOLVING_EVENT,
  resolvingEventFor,
  type CreateMaintenanceWindowRequest,
  type WebhookDelivery,
  type MaintenanceWindow,
  type MaintenanceWindowState,
  type MaintenanceWindowView,
  type UpdateMaintenanceWindowRequest,
  type WebhookEventType,
} from '@betterdb/shared';
import type { StoragePort } from '../../common/interfaces/storage-port.interface';
import { ConnectionRegistry } from '../../connections/connection-registry.service';
import { RECOVERY_QUIET_MS } from '../../monitor/write-rejection';

/** How often the in-memory copy is reloaded, so windows created on another replica apply here too. */
export const MAINTENANCE_REFRESH_INTERVAL_MS = 30_000;

/** How often ended windows are checked for alerts that are still open and must be sent now. */
export const MAINTENANCE_REPLAY_INTERVAL_MS = 15_000;

/**
 * How long a held opener waits after the last window covering it stops, before
 * it is sent. Recoveries are reported late (writes.recovered only after
 * RECOVERY_QUIET_MS without rejections, instance.up on the next poll), so an
 * admin who ends a window right after the last step would otherwise page for
 * planned work. A recovery that arrives in this time cancels the opener.
 */
export const MAINTENANCE_REPLAY_SETTLE_MS = RECOVERY_QUIET_MS + 30_000;

/** A window may start this far in the past (clock skew between the browser and the server). */
const START_SKEW_MS = 5 * 60_000;

/** Delivery statuses that mean at least one receiver took (or is still taking) the alert. */
const ACCEPTED_STATUSES: ReadonlySet<DeliveryStatus> = new Set([
  DeliveryStatus.SUCCESS,
  DeliveryStatus.RETRYING,
  DeliveryStatus.PENDING,
]);

/** Ended windows returned by list() when no state filter is given. */
const RECENT_ENDED_LIMIT = 20;

export type MaintenanceReplayHandler = (
  event: WebhookEventType,
  data: Record<string, unknown>,
  connectionId: string | undefined,
) => Promise<unknown>;

interface PendingOpen {
  event: WebhookEventType;
  data: Record<string, unknown>;
  connectionId: string | undefined;
  window: MaintenanceWindow;
  /** When no window covered it any more; it is sent MAINTENANCE_REPLAY_SETTLE_MS later. */
  uncoveredAt?: number;
}

/**
 * Maintenance windows silence webhook alerts during planned work.
 *
 * The dispatcher asks findSuppressing() for every event, so it reads an
 * in-memory copy and never touches storage on the hot path. Until the first
 * load succeeds it suppresses nothing: losing a page because storage was down
 * is worse than paging during maintenance.
 *
 * An opening event that was silenced (instance.down, writes.rejected,
 * failover.started) and is still unresolved when its window ends is sent
 * then, so a condition that outlives the maintenance still pages. The
 * reverse also holds: a recovery whose opener was sent before the window
 * is always sent, so a PagerDuty incident opened before the maintenance is
 * not left open by a silenced resolve.
 */
@Injectable()
export class MaintenanceWindowService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MaintenanceWindowService.name);
  private windows: MaintenanceWindow[] = [];
  private loaded = false;
  private refreshTimer: NodeJS.Timeout | null = null;
  private replayTimer: NodeJS.Timeout | null = null;
  private replayHandler: MaintenanceReplayHandler | null = null;
  private readonly pendingOpens = new Map<string, PendingOpen>();
  /** Openers that were sent (not silenced) and have not been resolved yet. */
  private readonly deliveredOpens = new Set<string>();
  /** Openers evaluated as unsuppressed whose delivery has not settled yet (refcount per key). */
  private readonly inFlightOpens = new Map<string, number>();
  /** False when rebuilding from stored deliveries failed: resolvers are then never suppressed. */
  private lifecycleStateKnown = true;
  /** Bumped by every local write, so a list() started before it cannot overwrite it. */
  private mutationSeq = 0;

  constructor(
    @Inject('STORAGE_CLIENT') private readonly storage: StoragePort,
    @Optional() private readonly connectionRegistry?: ConnectionRegistry,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.refresh();
    await this.rebuildLifecycleState();
    this.refreshTimer = setInterval(() => void this.refresh(), MAINTENANCE_REFRESH_INTERVAL_MS);
    this.refreshTimer.unref?.();
    this.replayTimer = setInterval(() => void this.replayEnded(), MAINTENANCE_REPLAY_INTERVAL_MS);
    this.replayTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    if (this.replayTimer) clearInterval(this.replayTimer);
    this.refreshTimer = null;
    this.replayTimer = null;
  }

  /** The dispatcher registers how a held-back alert is sent once its window ends. */
  setReplayHandler(handler: MaintenanceReplayHandler): void {
    this.replayHandler = handler;
  }

  async refresh(): Promise<void> {
    const seq = this.mutationSeq;
    try {
      const windows = await this.storage.getMaintenanceWindowRepository().list();
      // A local write landed while this read was in flight; its own refresh follows.
      if (seq !== this.mutationSeq) return;
      this.windows = windows;
      this.loaded = true;
    } catch (error) {
      this.logger.warn(
        `Failed to load maintenance windows (keeping ${this.loaded ? 'the last copy' : 'none'}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * The active window that silences `event` for `connectionId`, or null.
   * When several overlap, the one that ends last, so a suppressed delivery
   * names the window that actually keeps the alert quiet. Synchronous:
   * called for every event.
   */
  findSuppressing(
    event: WebhookEventType,
    connectionId: string | undefined,
    at: number = Date.now(),
  ): MaintenanceWindow | null {
    if (!this.loaded) return null;
    let best: MaintenanceWindow | null = null;
    for (const window of this.windows) {
      if (!maintenanceWindowCovers(window, event, connectionId, at)) continue;
      if (best === null || maintenanceWindowEffectiveEnd(window) > maintenanceWindowEffectiveEnd(best)) {
        best = window;
      }
    }
    return best;
  }

  /**
   * Decide whether one event is silenced, and keep the open/resolved
   * bookkeeping exact. The dispatcher calls this once per event.
   *
   * - A silenced opener is remembered so it can be sent when the window ends.
   * - A resolver closes both lists. It is sent even inside a window when its
   *   opener was sent: suppressing that resolve would leave the incident the
   *   opener raised (PagerDuty, Opsgenie-style tools) open for good.
   */
  evaluate(
    event: WebhookEventType,
    data: Record<string, unknown>,
    connectionId: string | undefined,
    at: number,
  ): MaintenanceWindow | null {
    const window = this.findSuppressing(event, connectionId, at);

    // A resolver (instance.up, writes.recovered, failover.completed).
    const closedOpener = openingEventFor(event);
    if (closedOpener !== undefined) {
      const key = pendingKey(closedOpener, connectionId, data);
      const openerWasSent = this.deliveredOpens.delete(key) || this.inFlightOpens.has(key);
      const held = this.pendingOpens.get(key);
      this.pendingOpens.delete(key);
      // Unknown state: a spurious recovery is acceptable, a missing one is not.
      if (!this.lifecycleStateKnown) return null;
      if (openerWasSent) return null;
      // Its opener is still held (inside the settle period after the window):
      // the opener is cancelled, so this recovery has nothing to close either.
      return window ?? held?.window ?? null;
    }

    // An opener (instance.down, writes.rejected, failover.started).
    if (resolvingEventFor(event) !== undefined) {
      const key = pendingKey(event, connectionId, data);
      if (window === null) {
        // Settled by settleOpener once the dispatcher knows whether a webhook accepted it.
        this.pendingOpens.delete(key);
        this.inFlightOpens.set(key, (this.inFlightOpens.get(key) ?? 0) + 1);
      } else {
        // Leave deliveredOpens alone: if the condition already paged before the
        // window (e.g. writes.rejected, then an escalated re-send inside it), its
        // recovery must still be sent so that incident can close.
        this.pendingOpens.set(key, { event, data, connectionId, window });
      }
    }
    return window;
  }

  /**
   * Called by the dispatcher when an unsuppressed opener's delivery settles;
   * `accepted` is true when at least one webhook succeeded or is retrying.
   */
  settleOpener(
    event: WebhookEventType,
    connectionId: string | undefined,
    accepted: boolean,
    data?: Record<string, unknown>,
  ): void {
    if (resolvingEventFor(event) === undefined) return;
    const key = pendingKey(event, connectionId, data);
    const remaining = (this.inFlightOpens.get(key) ?? 0) - 1;
    if (remaining > 0) this.inFlightOpens.set(key, remaining);
    else this.inFlightOpens.delete(key);
    if (accepted) this.deliveredOpens.add(key);
  }

  /**
   * True while this opener is held for replay. A held suppressed row must not
   * be retried by hand: it would page without the delivered bookkeeping, and
   * the held copy would be sent again when the window ends.
   */
  isHeld(event: WebhookEventType, data: Record<string, unknown> | undefined, connectionId: string | undefined): boolean {
    if (resolvingEventFor(event) === undefined) return false;
    return this.pendingOpens.has(pendingKey(event, connectionId, data));
  }

  /**
   * Send silenced openers that no window has covered for
   * MAINTENANCE_REPLAY_SETTLE_MS. A recovery reported in that time cancels them.
   */
  async replayEnded(now: number = Date.now()): Promise<number> {
    if (this.replayHandler === null || this.pendingOpens.size === 0) return 0;
    // Until the window list has loaded we can't tell whether a restored
    // opener's window is still active (windowFromDelivery falls back to a
    // synthetic, already-ended window). Holding is safe: nothing new is
    // suppressed while unloaded (fail-open), and the next refresh unblocks it.
    if (!this.loaded) return 0;
    let replayed = 0;
    for (const [key, pending] of [...this.pendingOpens]) {
      // Earlier iterations awaited deliveries: the opener may have been resolved,
      // replaced or claimed by another replay since the snapshot was taken.
      if (this.pendingOpens.get(key) !== pending) continue;
      // Held only while a window still covers it now. That releases it when its
      // window ended, was deleted (missing from a successful load) or no longer
      // lists the event after an edit.
      const covering = this.findSuppressing(pending.event, pending.connectionId, now);
      if (covering !== null) {
        pending.window = covering;
        pending.uncoveredAt = undefined;
        continue;
      }
      const stored = this.windows.find((window) => window.id === pending.window.id);
      const source = stored === undefined ? pending.window : this.lastToCover(pending, stored, now);
      // Without the row (deleted, perhaps before this process started) the real
      // end is unknown, so the settle period starts when that is noticed.
      pending.uncoveredAt ??=
        stored === undefined ? now : Math.min(maintenanceWindowEffectiveEnd(source), now);
      if (now < pending.uncoveredAt + MAINTENANCE_REPLAY_SETTLE_MS) continue;
      const current = { ...source, endedAt: pending.uncoveredAt };
      this.pendingOpens.delete(key);
      try {
        await this.replayHandler(
          pending.event,
          {
            ...pending.data,
            replayedAfterMaintenance: true,
            maintenanceWindow: {
              id: current.id,
              name: current.name,
              endedAt: maintenanceWindowEffectiveEnd(current),
            },
          },
          pending.connectionId,
        );
        replayed++;
      } catch (error) {
        this.logger.error(
          `Failed to send ${pending.event} held back by maintenance window ${current.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return replayed;
  }

  /**
   * The window that covered a held opener last: `named`, or one that took over
   * from it and ended later. After a restart only the window named in the
   * delivery is known, and its end can be long before coverage really stopped.
   */
  private lastToCover(pending: PendingOpen, named: MaintenanceWindow, now: number): MaintenanceWindow {
    let last = named;
    for (const window of this.windows) {
      const end = maintenanceWindowEffectiveEnd(window);
      if (end > now || end <= maintenanceWindowEffectiveEnd(last)) continue;
      // Active until just before its end, unless it was cancelled before it started.
      if (maintenanceWindowCovers(window, pending.event, pending.connectionId, end - 1)) last = window;
    }
    return last;
  }

  async list(state?: MaintenanceWindowState, now: number = Date.now()): Promise<MaintenanceWindowView[]> {
    const windows = await this.storage.getMaintenanceWindowRepository().list();
    const views = windows.map((window) => toView(window, now));
    if (state !== undefined) return views.filter((view) => view.state === state).sort(byStateOrder);
    const open = views.filter((view) => view.state !== 'ended');
    const ended = views
      .filter((view) => view.state === 'ended')
      .sort((a, b) => maintenanceWindowEffectiveEnd(b) - maintenanceWindowEffectiveEnd(a))
      .slice(0, RECENT_ENDED_LIMIT);
    return [...open.sort(byStateOrder), ...ended];
  }

  async get(id: string, now: number = Date.now()): Promise<MaintenanceWindowView> {
    return toView(await this.require(id), now);
  }

  async create(
    input: CreateMaintenanceWindowRequest,
    createdBy: string | null,
    now: number = Date.now(),
  ): Promise<MaintenanceWindowView> {
    const startsAt = input.startsAt ?? now;
    if (startsAt < now - START_SKEW_MS) {
      throw new BadRequestException('startsAt cannot be in the past');
    }
    validateRange(startsAt, input.endsAt);
    if (input.endsAt <= now) {
      throw new BadRequestException('endsAt must be in the future');
    }
    const connectionId = input.connectionId ?? null;
    if (connectionId !== null && this.connectionRegistry !== undefined) {
      if (this.connectionRegistry.getConfig(connectionId) === null) {
        throw new BadRequestException(`Connection '${connectionId}' not found`);
      }
    }

    const repo = this.storage.getMaintenanceWindowRepository();
    const open = (await repo.list()).filter((window) => maintenanceWindowState(window, now) !== 'ended');
    if (open.length >= MAX_OPEN_MAINTENANCE_WINDOWS) {
      throw new BadRequestException(
        `At most ${MAX_OPEN_MAINTENANCE_WINDOWS} scheduled or active maintenance windows are allowed`,
      );
    }

    const window: MaintenanceWindow = {
      id: randomUUID(),
      name: requireName(input.name),
      reason: normalizeReason(input.reason),
      connectionId,
      events: dedupe(input.events ?? []),
      startsAt,
      endsAt: input.endsAt,
      endedAt: null,
      createdBy,
      createdAt: now,
      updatedAt: now,
    };
    await repo.save(window);
    await this.applyLocally(window);
    this.logger.log(
      `Maintenance window ${window.id} "${window.name}" scheduled ${new Date(startsAt).toISOString()} - ${new Date(window.endsAt).toISOString()} for ${connectionId ?? 'all connections'}`,
    );
    return toView(window, now);
  }

  async update(
    id: string,
    patch: UpdateMaintenanceWindowRequest,
    now: number = Date.now(),
  ): Promise<MaintenanceWindowView> {
    const existing = await this.require(id);
    const state = maintenanceWindowState(existing, now);
    if (state === 'ended') {
      throw new ConflictException('An ended maintenance window cannot be changed');
    }
    if (patch.startsAt !== undefined && state !== 'scheduled') {
      throw new BadRequestException('startsAt can only change before the window starts');
    }
    if (patch.startsAt !== undefined && patch.startsAt < now - START_SKEW_MS) {
      throw new BadRequestException('startsAt cannot be in the past');
    }

    const updated: MaintenanceWindow = {
      ...existing,
      name: patch.name !== undefined ? requireName(patch.name) : existing.name,
      reason: patch.reason !== undefined ? normalizeReason(patch.reason) : existing.reason,
      events: patch.events !== undefined ? dedupe(patch.events) : existing.events,
      startsAt: patch.startsAt ?? existing.startsAt,
      endsAt: patch.endsAt ?? existing.endsAt,
      updatedAt: nextVersion(existing, now),
    };
    validateRange(updated.startsAt, updated.endsAt);
    if (updated.endsAt <= now) {
      throw new BadRequestException('endsAt must be in the future; use POST /maintenance-windows/:id/end to end it now');
    }

    await this.saveIfUnchanged(updated, existing);
    await this.applyLocally(updated);
    return toView(updated, now);
  }

  /** End an active window now, or cancel a scheduled one. */
  async end(id: string, now: number = Date.now()): Promise<MaintenanceWindowView> {
    const existing = await this.require(id);
    if (maintenanceWindowState(existing, now) === 'ended') {
      throw new ConflictException('Maintenance window has already ended');
    }
    const ended: MaintenanceWindow = { ...existing, endedAt: now, updatedAt: nextVersion(existing, now) };
    await this.saveIfUnchanged(ended, existing);
    await this.applyLocally(ended);
    this.replayInBackground(now);
    this.logger.log(`Maintenance window ${id} "${existing.name}" ended early`);
    return toView(ended, now);
  }

  async delete(id: string, now: number = Date.now()): Promise<void> {
    const existing = await this.require(id);
    const deleted = await this.storage.getMaintenanceWindowRepository().delete(id);
    if (!deleted) throw new NotFoundException(`Maintenance window ${id} not found`);
    // Deleting an active window ends it: held-back openers must still go out.
    const asEnded = { ...existing, endedAt: Math.min(existing.endedAt ?? now, now) };
    for (const pending of this.pendingOpens.values()) {
      if (pending.window.id === id) pending.window = asEnded;
    }
    await this.applyLocally(null, id);
    this.replayInBackground(now);
  }

  /**
   * Write `next` only if the stored row is still the one that was read, so an
   * edit racing an end or delete cannot reopen or recreate the window.
   */
  private async saveIfUnchanged(next: MaintenanceWindow, read: MaintenanceWindow): Promise<void> {
    const written = await this.storage
      .getMaintenanceWindowRepository()
      .saveIfUnchanged(next, read.updatedAt);
    if (written) return;
    const now = await this.storage.getMaintenanceWindowRepository().get(read.id);
    if (now === null) throw new NotFoundException(`Maintenance window ${read.id} not found`);
    throw new ConflictException('Maintenance window was changed by another request; reload and try again');
  }

  /**
   * Apply a write that storage confirmed to the in-memory copy before
   * returning, so the dispatcher follows it even if the reload after it fails.
   * Pass null and the id for a delete.
   */
  private async applyLocally(window: MaintenanceWindow | null, deletedId?: string): Promise<void> {
    this.mutationSeq++;
    const id = window?.id ?? deletedId;
    const rest = this.windows.filter((existing) => existing.id !== id);
    this.windows = window === null ? rest : [window, ...rest];
    await this.refresh();
  }

  /**
   * Held-back openers are sent after the request returns: a slow receiver must
   * not keep an admin's end or delete pending. Failures are logged per opener.
   */
  private replayInBackground(now: number): void {
    this.lastReplay = this.replayEnded(now).catch((error: unknown) => {
      this.logger.error(
        `Replay after ending a maintenance window failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 0;
    });
  }

  /** The replay started by the last end or delete, for tests. */
  lastReplay: Promise<number> = Promise.resolve(0);

  /**
   * Restore pendingOpens / deliveredOpens from stored deliveries after a
   * restart. Rows are ordered by the event's own timestamp, not insert time: a
   * suppressed row retried from the storage buffer can be inserted after the
   * resolver that followed it. Storage returns only the newest row per (connection, event,
   * status class), so there is no time bound and no truncation. Per opener:
   * - delivered when its newest accepted send is newer than its newest resolver;
   * - pending (held for replay) when its newest suppressed row is newer than
   *   its newest resolver.
   * Both can hold at once (paged before the window, escalated re-send
   * suppressed inside it): the live path keeps the delivered mark then, and so
   * does this. Bounded only by delivery retention. On failure resolvers are
   * never suppressed until the next restart.
   */
  private async rebuildLifecycleState(): Promise<void> {
    const events = [
      ...(Object.keys(WEBHOOK_RESOLVING_EVENT) as WebhookEventType[]),
      ...(Object.values(WEBHOOK_RESOLVING_EVENT) as WebhookEventType[]),
    ];
    interface Latest {
      accepted?: WebhookDelivery;
      suppressed?: WebhookDelivery;
      resolvedAt: number;
    }
    try {
      const rows = await this.storage.getLatestLifecycleDeliveries(events);
      const byKey = new Map<string, Latest>();
      const entry = (key: string): Latest => {
        let held = byKey.get(key);
        if (held === undefined) {
          held = { resolvedAt: Number.NEGATIVE_INFINITY };
          byKey.set(key, held);
        }
        return held;
      };

      for (const d of rows) {
        const data = d.payload.data;
        const closedOpener = openingEventFor(d.eventType);
        if (closedOpener !== undefined) {
          const held = entry(pendingKey(closedOpener, d.connectionId, data));
          held.resolvedAt = Math.max(held.resolvedAt, eventTime(d));
          continue;
        }
        if (resolvingEventFor(d.eventType) === undefined) continue;
        const held = entry(pendingKey(d.eventType, d.connectionId, data));
        if (d.status === DeliveryStatus.SUPPRESSED) {
          if (held.suppressed === undefined || eventTime(d) > eventTime(held.suppressed)) {
            held.suppressed = d;
          }
        } else if (ACCEPTED_STATUSES.has(d.status)) {
          if (held.accepted === undefined || eventTime(d) > eventTime(held.accepted)) {
            held.accepted = d;
          }
        }
      }

      for (const [key, held] of byKey) {
        if (held.accepted !== undefined && eventTime(held.accepted) > held.resolvedAt) {
          this.deliveredOpens.add(key);
        }
        // Held only when the suppression is the newest thing that happened to
        // this opener: a later accepted send means it was already replayed (or
        // re-sent), and restoring it would page again on every restart.
        const suppressed = held.suppressed;
        if (
          suppressed !== undefined &&
          eventTime(suppressed) > held.resolvedAt &&
          (held.accepted === undefined || eventTime(suppressed) > eventTime(held.accepted))
        ) {
          this.pendingOpens.set(key, {
            event: suppressed.eventType,
            data: suppressed.payload.data ?? {},
            connectionId: suppressed.connectionId,
            window: this.windowFromDelivery(suppressed),
          });
        }
      }
    } catch (error) {
      this.lifecycleStateKnown = false;
      this.logger.warn(
        `Could not rebuild maintenance lifecycle state; resolvers will not be suppressed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * The window named in a SUPPRESSED delivery's responseBody, from the loaded
   * copy. For a window that no longer exists this is a placeholder that covers
   * nothing; replayEnded then starts the settle period when it notices.
   */
  private windowFromDelivery(delivery: WebhookDelivery): MaintenanceWindow {
    const id = /\(([^()]+)\)$/.exec(delivery.responseBody ?? '')?.[1] ?? '';
    const known = this.windows.find((window) => window.id === id);
    if (known) return known;
    return {
      id,
      name: /"(.*)"/.exec(delivery.responseBody ?? '')?.[1] ?? 'unknown',
      reason: null,
      connectionId: delivery.connectionId ?? null,
      events: [],
      startsAt: delivery.createdAt,
      endsAt: delivery.createdAt,
      endedAt: delivery.createdAt,
      createdBy: null,
      createdAt: delivery.createdAt,
      updatedAt: delivery.createdAt,
    };
  }

  /** Held-back openers, for tests and diagnostics. */
  pendingReplayCount(): number {
    return this.pendingOpens.size;
  }

  private async require(id: string): Promise<MaintenanceWindow> {
    const window = await this.storage.getMaintenanceWindowRepository().get(id);
    if (window === null) throw new NotFoundException(`Maintenance window ${id} not found`);
    return window;
  }
}

/**
 * Opener/resolver state is kept per connection, event and subject. The subject
 * separates instances of one condition on a connection (divergence is per
 * replica), so one replica's recovery cannot close another's opener.
 */
function pendingKey(
  event: WebhookEventType,
  connectionId: string | undefined,
  data: Record<string, unknown> | undefined,
): string {
  return `${connectionId ?? ''}|${event}|${lifecycleSubject(event, data)}`;
}

/** When the event happened (payload timestamp), falling back to insert time. */
function eventTime(delivery: WebhookDelivery): number {
  const at = delivery.payload.timestamp;
  return typeof at === 'number' && Number.isFinite(at) ? at : delivery.createdAt;
}

/**
 * The version a write stores: strictly newer than the one it read, so a
 * competing write in the same millisecond still fails the compare-and-set.
 */
function nextVersion(existing: MaintenanceWindow, now: number): number {
  return Math.max(now, existing.updatedAt + 1);
}

function requireName(raw: string): string {
  const name = raw.trim();
  if (name === '') throw new BadRequestException('name must not be blank');
  return name;
}

/** Largest epoch ms a Date can represent. */
const MAX_DATE_MS = 8_640_000_000_000_000;

function validateRange(startsAt: number, endsAt: number): void {
  for (const value of [startsAt, endsAt]) {
    if (!Number.isFinite(value) || Math.abs(value) > MAX_DATE_MS) {
      throw new BadRequestException('startsAt and endsAt must be valid dates');
    }
  }
  if (!(endsAt > startsAt)) {
    throw new BadRequestException('endsAt must be after startsAt');
  }
  if (endsAt - startsAt > MAX_MAINTENANCE_WINDOW_MS) {
    throw new BadRequestException('A maintenance window can last at most 7 days');
  }
}

function normalizeReason(reason: string | null | undefined): string | null {
  if (reason === undefined || reason === null) return null;
  const trimmed = reason.trim();
  return trimmed === '' ? null : trimmed;
}

function dedupe(events: WebhookEventType[]): WebhookEventType[] {
  return [...new Set(events)];
}

function toView(window: MaintenanceWindow, now: number): MaintenanceWindowView {
  return { ...window, state: maintenanceWindowState(window, now) };
}

const STATE_ORDER: Record<MaintenanceWindowState, number> = { active: 0, scheduled: 1, ended: 2 };

function byStateOrder(a: MaintenanceWindowView, b: MaintenanceWindowView): number {
  return STATE_ORDER[a.state] - STATE_ORDER[b.state] || a.startsAt - b.startsAt;
}
