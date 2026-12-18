import type { MaintenanceWindow } from '@betterdb/shared';

export interface MaintenanceWindowRepository {
  /** Every stored window, newest start first. */
  list(): Promise<MaintenanceWindow[]>;
  get(id: string): Promise<MaintenanceWindow | null>;
  /** Insert or replace by id. */
  save(window: MaintenanceWindow): Promise<void>;
  /**
   * Replace an existing row only if its updatedAt still equals
   * `expectedUpdatedAt`. Returns false when the row changed or was deleted,
   * so a stale edit cannot reopen or recreate a window.
   */
  saveIfUnchanged(window: MaintenanceWindow, expectedUpdatedAt: number): Promise<boolean>;
  delete(id: string): Promise<boolean>;
  /** Deletes windows that stopped silencing before `endedBefore` (epoch ms). */
  prune(endedBefore: number): Promise<number>;
}
