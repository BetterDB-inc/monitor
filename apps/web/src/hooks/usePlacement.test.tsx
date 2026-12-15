import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PLACEMENT_SETTINGS,
  type PlacementAction,
  type PlacementStatus,
} from '@betterdb/shared';
import { ApiError, PaymentRequiredError } from '../api/client';
import {
  listFinishedActions,
  listOpenActions,
  placementActionsQueryKey,
  placementQueryKey,
  usePlacement,
  usePlacementActions,
  usePlacementPause,
} from './usePlacement';

const mocks = vi.hoisted(() => ({
  setMode: vi.fn(),
  showUpgradePrompt: vi.fn(),
  setPolicy: vi.fn(),
  approveAction: vi.fn(),
  rejectAction: vi.fn(),
  pause: vi.fn(),
  listActions: vi.fn(),
}));

vi.mock('../api/placement', () => ({
  placementApi: {
    get: vi.fn(),
    setMode: mocks.setMode,
    setPolicy: mocks.setPolicy,
    listActions: mocks.listActions,
    approveAction: mocks.approveAction,
    rejectAction: mocks.rejectAction,
    cancelAction: vi.fn(),
    pause: mocks.pause,
    resume: vi.fn(),
  },
}));
vi.mock('../api/metrics', () => ({ metricsApi: { discoverClusterNodes: vi.fn() } }));
vi.mock('./useLicense', () => ({ useLicense: () => ({ hasFeature: () => true }) }));
vi.mock('./useUpgradePrompt', () => ({
  useUpgradePrompt: () => ({ showUpgradePrompt: mocks.showUpgradePrompt }),
}));
vi.mock('./usePolling', () => ({ usePolling: () => ({ data: undefined, error: null }) }));

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(client, 'invalidateQueries');
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => usePlacement('conn-a'), { wrapper });
  return { result, invalidate, client, wrapper };
}

const proposal = {
  id: 'act-1',
  plan: {
    moves: [
      {
        targetShardId: 'b2',
        targetAddr: '10.0.0.2:6379',
        ranges: [[0, 9]],
        slotCount: 10,
        keyCount: 5,
        cpuUsecPerSecond: 1,
        shareOfShard: 0.1,
      },
    ],
  },
} as unknown as PlacementAction;

describe('usePlacement', () => {
  beforeEach(() => vi.clearAllMocks());

  it('reads the placement status again when a save meets a newer version', async () => {
    mocks.setPolicy.mockRejectedValue(
      new ApiError('stale', 409, { message: 'stale', reason: 'version_conflict' }),
    );
    const { result, invalidate } = setup();

    await expect(result.current.savePolicy(DEFAULT_PLACEMENT_SETTINGS, 3)).rejects.toThrow();

    expect(invalidate).toHaveBeenCalledWith({ queryKey: placementQueryKey('conn-a') });
  });

  it('shows the upgrade prompt when Auto needs a licence the install does not have', async () => {
    const refused = new PaymentRequiredError({
      message: 'This feature requires an Enterprise license',
      feature: 'placementAuto',
      currentTier: 'pro',
      requiredTier: 'Enterprise',
      upgradeUrl: 'https://betterdb.com/pricing',
    });
    mocks.setMode.mockRejectedValue(refused);
    const { result } = setup();

    result.current.setMode('auto', 'conn-a');

    await waitFor(() => expect(mocks.showUpgradePrompt).toHaveBeenCalledWith(refused));
  });

  it('leaves the placement status alone when a save fails for another reason', async () => {
    mocks.setPolicy.mockRejectedValue(new ApiError('bad', 400, { errors: ['bad'] }));
    const { result, invalidate } = setup();

    await expect(result.current.savePolicy(DEFAULT_PLACEMENT_SETTINGS, 3)).rejects.toThrow();

    expect(invalidate).not.toHaveBeenCalled();
  });
});

describe('usePlacementActions', () => {
  beforeEach(() => vi.clearAllMocks());

  it('approves with exactly the moves of the proposal', async () => {
    mocks.approveAction.mockResolvedValue({});
    const { wrapper } = setup();
    const { result } = renderHook(() => usePlacementActions('conn-a'), { wrapper });

    await result.current.approve(proposal);

    expect(mocks.approveAction).toHaveBeenCalledWith('conn-a', 'act-1', [
      { targetShardId: 'b2', ranges: [[0, 9]] },
    ]);
  });

  it('reads the actions again when the proposal is no longer what was shown', async () => {
    mocks.approveAction.mockRejectedValue(
      new ApiError('Conflict', 409, { reason: 'plan_changed' }),
    );
    const { wrapper, invalidate } = setup();
    const { result } = renderHook(() => usePlacementActions('conn-a'), { wrapper });

    await expect(result.current.approve(proposal)).rejects.toThrow();

    expect(invalidate).toHaveBeenCalledWith({ queryKey: placementActionsQueryKey('conn-a') });
  });

  it('reads the actions again when the safety checks hold an approval back', async () => {
    mocks.approveAction.mockRejectedValue(new ApiError('Forbidden', 403, { blockedBy: 'gate' }));
    const { wrapper, invalidate } = setup();
    const { result } = renderHook(() => usePlacementActions('conn-a'), { wrapper });

    await expect(result.current.approve(proposal)).rejects.toThrow();

    expect(invalidate).toHaveBeenCalledWith({ queryKey: placementActionsQueryKey('conn-a') });
  });

  it('leaves the actions alone when the safety checks hold a reject back', async () => {
    mocks.rejectAction.mockRejectedValue(new ApiError('Forbidden', 403, { blockedBy: 'gate' }));
    const { wrapper, invalidate } = setup();
    const { result } = renderHook(() => usePlacementActions('conn-a'), { wrapper });

    await expect(result.current.reject(proposal)).rejects.toThrow();

    expect(invalidate).not.toHaveBeenCalledWith({
      queryKey: placementActionsQueryKey('conn-a'),
    });
  });
});

describe('listOpenActions', () => {
  beforeEach(() => vi.clearAllMocks());

  const open = (id: string) => ({ id }) as PlacementAction;

  it('reads one page when the first answers without a cursor', async () => {
    mocks.listActions.mockResolvedValueOnce({ items: [open('a1')], nextCursor: null });

    await expect(listOpenActions('conn-a')).resolves.toEqual({
      items: [open('a1')],
      nextCursor: null,
    });
    expect(mocks.listActions).toHaveBeenCalledTimes(1);
  });

  it('follows the cursor and joins the pages', async () => {
    mocks.listActions
      .mockResolvedValueOnce({ items: [open('a1'), open('a2')], nextCursor: 'c1' })
      .mockResolvedValueOnce({ items: [open('a3')], nextCursor: null });

    await expect(listOpenActions('conn-a')).resolves.toEqual({
      items: [open('a1'), open('a2'), open('a3')],
      nextCursor: null,
    });
    expect(mocks.listActions).toHaveBeenLastCalledWith(
      'conn-a',
      expect.objectContaining({ cursor: 'c1' }),
      undefined,
    );
  });

  it('reads every page until the cursor runs out, past 10 pages', async () => {
    for (let page = 1; page <= 11; page += 1) {
      mocks.listActions.mockResolvedValueOnce({
        items: [open(`a${page}`)],
        nextCursor: page < 11 ? `c${page}` : null,
      });
    }

    const page = await listOpenActions('conn-a');

    expect(mocks.listActions).toHaveBeenCalledTimes(11);
    expect(page.items).toHaveLength(11);
    expect(page.items.at(-1)).toEqual(open('a11'));
    expect(page.nextCursor).toBeNull();
  });

  it('stops when the server hands back a cursor it already gave', async () => {
    mocks.listActions
      .mockResolvedValueOnce({ items: [open('a1')], nextCursor: 'c1' })
      .mockResolvedValueOnce({ items: [open('a2')], nextCursor: 'c2' })
      .mockResolvedValue({ items: [open('a3')], nextCursor: 'c1' });

    const page = await listOpenActions('conn-a');

    expect(mocks.listActions).toHaveBeenCalledTimes(3);
    expect(page.items).toEqual([open('a1'), open('a2'), open('a3')]);
  });
});

describe('listFinishedActions', () => {
  beforeEach(() => vi.clearAllMocks());

  const ended = (id: string) => ({ id }) as PlacementAction;

  it('follows the cursor over the same span and joins the pages', async () => {
    mocks.listActions
      .mockResolvedValueOnce({ items: [ended('a1')], nextCursor: 'c1' })
      .mockResolvedValueOnce({ items: [ended('a2')], nextCursor: null });

    await expect(listFinishedActions('conn-a', 1_000)).resolves.toEqual({
      items: [ended('a1'), ended('a2')],
      nextCursor: null,
    });
    expect(mocks.listActions).toHaveBeenNthCalledWith(
      1,
      'conn-a',
      expect.objectContaining({ from: 1_000, states: expect.arrayContaining(['succeeded']) }),
      undefined,
    );
    expect(mocks.listActions).toHaveBeenNthCalledWith(
      2,
      'conn-a',
      expect.objectContaining({ from: 1_000, cursor: 'c1' }),
      undefined,
    );
  });
});

describe('usePlacementPause', () => {
  beforeEach(() => vi.clearAllMocks());

  it('keeps the status the pause returns', async () => {
    const paused = { connectionId: 'conn-a', pausedAt: 5_000 } as PlacementStatus;
    mocks.pause.mockResolvedValue(paused);
    const { wrapper, client } = setup();
    const { result } = renderHook(() => usePlacementPause('conn-a'), { wrapper });

    await result.current.pause();

    expect(client.getQueryData(placementQueryKey('conn-a'))).toEqual(paused);
  });
});
