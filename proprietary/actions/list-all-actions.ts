import type { Action, ActionListParams, ActionPage } from '@betterdb/shared';

export interface ActionLister {
  listActions(connectionId: string, params: ActionListParams): Promise<ActionPage>;
}

const PAGE_SIZE = 200;

// Every page of a listing. Callers bound it with createdFrom or to open states, so it stays
// small.
export async function listAllActions(
  storage: ActionLister,
  connectionId: string,
  params: Omit<ActionListParams, 'cursor' | 'limit'>,
): Promise<Action[]> {
  const items: Action[] = [];
  let cursor: string | undefined;
  do {
    const page = await storage.listActions(connectionId, {
      ...params,
      ...(cursor ? { cursor } : {}),
      limit: PAGE_SIZE,
    });
    items.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return items;
}
