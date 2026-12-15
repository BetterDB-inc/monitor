import { describe, expect, it } from 'vitest';
import type { InboxItem } from '@betterdb/shared';
import { ACTIONS_FAST_POLL_MS, ACTIONS_SLOW_POLL_MS, inboxPollInterval } from './useActions';

const item = (state: string) => ({ state }) as InboxItem;

describe('inboxPollInterval', () => {
  it('polls every 10 seconds while an action is waiting to run or running', () => {
    expect(
      inboxPollInterval([
        { items: [item('proposed')], nextCursor: 'c', openCount: 2 },
        { items: [item('approved')], nextCursor: null, openCount: 2 },
      ]),
    ).toBe(ACTIONS_FAST_POLL_MS);
    expect(inboxPollInterval([{ items: [item('running')], nextCursor: null, openCount: 1 }])).toBe(
      ACTIONS_FAST_POLL_MS,
    );
  });

  it('polls every minute otherwise', () => {
    expect(inboxPollInterval([{ items: [item('proposed')], nextCursor: null, openCount: 1 }])).toBe(
      ACTIONS_SLOW_POLL_MS,
    );
    expect(inboxPollInterval(undefined)).toBe(ACTIONS_SLOW_POLL_MS);
  });
});
