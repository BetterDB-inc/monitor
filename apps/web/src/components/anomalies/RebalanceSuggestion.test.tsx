import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { PlacementBlocker, PlacementMode } from '@betterdb/shared';
import type {
  HotShardDetail,
  RebalanceNoPlanReason,
  RebalancePlan,
  RebalanceVerdict,
} from '../../types/anomaly';

const { getAnomalyEvents, getHotShards, runRebalance, copyToClipboard, canMutate } = vi.hoisted(
  () => ({
    getAnomalyEvents: vi.fn(),
    getHotShards: vi.fn(),
    runRebalance: vi.fn(),
    copyToClipboard: vi.fn(),
    canMutate: vi.fn(() => true),
  }),
);

vi.mock('../../api/metrics', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/metrics')>();
  return { ...actual, metricsApi: { getAnomalyEvents, getHotShards, runRebalance } };
});
vi.mock('../../lib/clipboard', () => ({ copyToClipboard }));
vi.mock('../../hooks/useCanMutate', () => ({ useCanMutate: canMutate }));

import { ApiError } from '../../api/client';

import { RebalanceSuggestion } from './RebalanceSuggestion';
import { placementActionsQueryKey } from '../../hooks/usePlacement';

const EVENT = { id: 'evt-1', metricType: 'hot_shard', resolved: false };
const SOURCE = '3f2a9c1e77aa5d0c9b1e4f6a8c2d0e1f3a5b7c9d';
const TARGET = '9c4e1b7a2d5f8036a1c3e5f7092b4d6f8a0c2e4b';
const OTHER = '5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f80';
const MIGRATESLOTS = `CLUSTER MIGRATESLOTS SLOTSRANGE 2000 2410 NODE ${TARGET}`;

function plan(overrides: Partial<RebalancePlan> = {}): RebalancePlan {
  return {
    kind: 'plan',
    action: 'spread',
    effect: 'resolves',
    sourceShardId: SOURCE,
    moves: [
      {
        targetShardId: TARGET,
        targetAddr: '10.0.0.3:6379',
        ranges: [[2000, 2410]],
        slotCount: 411,
        keyCount: 48_210,
        cpuUsecPerSecond: 262_000,
        shareOfShard: 0.28,
      },
    ],
    pinnedSlots: [],
    projection: [
      {
        shardId: SOURCE,
        nodeAddr: '10.0.0.1:6379',
        role: 'source',
        before: { cpuUsecPerSecond: 930_000, share: 0.61, ratio: 3.1 },
        after: { cpuUsecPerSecond: 668_000, share: 0.44, ratio: 1.19 },
      },
      {
        shardId: TARGET,
        nodeAddr: '10.0.0.3:6379',
        role: 'target',
        before: { cpuUsecPerSecond: 300_000, share: 0.2, ratio: 1 },
        after: { cpuUsecPerSecond: 562_000, share: 0.37, ratio: 1 },
      },
      {
        shardId: OTHER,
        nodeAddr: '10.0.0.2:6379',
        role: 'other',
        before: { cpuUsecPerSecond: 290_000, share: 0.19, ratio: 0.97 },
        after: { cpuUsecPerSecond: 290_000, share: 0.19, ratio: 0.52 },
      },
    ],
    medianBefore: 300_000,
    medianAfter: 562_000,
    warnings: [{ code: 'source_fork', shardId: SOURCE }],
    plannedAfter: [],
    support: 'valkey_atomic',
    commands: [{ nodeAddr: '10.0.0.1:6379', text: MIGRATESLOTS }],
    ...overrides,
  };
}

function noPlan(reason: RebalanceNoPlanReason, pinnedSlots = [] as RebalancePlan['pinnedSlots']) {
  return { kind: 'no_plan', action: 'spread', reason, pinnedSlots } as const;
}

function hotShard(
  rebalance: RebalanceVerdict | undefined,
  overrides: Partial<HotShardDetail> = {},
): HotShardDetail {
  return {
    eventId: 'evt-1',
    captureAvailable: false,
    shardId: SOURCE,
    nodeAddr: '10.0.0.1:6379',
    slotCount: 5461,
    since: 1_000,
    sampledAt: 61_000,
    cpu: { perSecond: 930_000, share: 0.61, median: 300_000, ratio: 3.1 },
    network: { perSecond: 0, share: 0, median: 0 },
    topSlots: [],
    topKeys: [],
    keySource: 'unavailable',
    keysSampled: 0,
    rebalance,
    ...overrides,
  };
}

async function show(
  hotShards: HotShardDetail[] | Error,
  {
    events = [EVENT] as unknown[],
    connected = true,
    mode,
    runnable,
  }: { events?: unknown[]; connected?: boolean; mode?: PlacementMode; runnable?: boolean } = {},
): Promise<QueryClient> {
  getAnomalyEvents.mockResolvedValue(events);
  if (hotShards instanceof Error) getHotShards.mockRejectedValue(hotShards);
  else getHotShards.mockResolvedValue(hotShards);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RebalanceSuggestion
        connectionId={connected ? 'conn-1' : undefined}
        mode={mode}
        runnable={runnable}
      />
    </QueryClientProvider>,
  );
  await act(async () => {
    await client.invalidateQueries();
  });
  return client;
}

const panel = () => screen.findByRole('region', { name: /hot shard 3f2a9c1e/i });

describe('RebalanceSuggestion', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    copyToClipboard.mockResolvedValue(true);
    canMutate.mockReturnValue(true);
  });

  describe('running the plan', () => {
    const runnable = () => plan({ execution: { available: true } });

    it('stops an open confirmation from starting once the plan is not runnable', async () => {
      getAnomalyEvents.mockResolvedValue([EVENT]);
      getHotShards.mockResolvedValue([hotShard(runnable())]);
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const view = (runnable: boolean) => (
        <QueryClientProvider client={client}>
          <RebalanceSuggestion connectionId="conn-1" runnable={runnable} />
        </QueryClientProvider>
      );
      const { rerender } = render(view(true));
      await act(async () => {
        await client.invalidateQueries();
      });
      fireEvent.click(within(await panel()).getByRole('button', { name: 'Run this plan' }));
      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByRole('button', { name: 'Start the migration' })).toBeEnabled();

      rerender(view(false));

      expect(within(dialog).getByRole('button', { name: 'Start the migration' })).toBeDisabled();
    });

    it('starts the confirmed moves after the admin confirms', async () => {
      runRebalance.mockResolvedValue({});
      await show([hotShard(runnable())]);
      const region = await panel();
      expect(region).toHaveTextContent('Or start it from BetterDB below.');

      fireEvent.click(within(region).getByRole('button', { name: 'Run this plan' }));
      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent('BetterDB sends one CLUSTER MIGRATESLOTS to the hot shard at 10.0.0.1:6379.');
      expect(dialog).toHaveTextContent('Cancel stops every slot migration on the hot shard');
      expect(dialog).toHaveTextContent('The hot shard forks to send the slots');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Start the migration' }));

      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(runRebalance).toHaveBeenCalledWith(SOURCE, [
        { targetShardId: TARGET, ranges: [[2000, 2410]] },
      ]);
    });

    it('refreshes the running slot moves of the placement card after a run', async () => {
      runRebalance.mockResolvedValue({});
      const client = await show([hotShard(runnable())]);
      const invalidate = vi.spyOn(client, 'invalidateQueries');

      fireEvent.click(within(await panel()).getByRole('button', { name: 'Run this plan' }));
      const dialog = await screen.findByRole('dialog');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Start the migration' }));

      await waitFor(() =>
        expect(invalidate).toHaveBeenCalledWith({ queryKey: placementActionsQueryKey('conn-1') }),
      );
    });

    const replaced = () =>
      plan({
        execution: { available: true },
        moves: [{ ...plan().moves[0], ranges: [[5000, 6000]] }],
      });

    it('holds the start back until the admin reviews a plan that changed while the dialog is open', async () => {
      runRebalance.mockResolvedValue({});
      const client = await show([hotShard(runnable())]);
      fireEvent.click(within(await panel()).getByRole('button', { name: 'Run this plan' }));
      const dialog = await screen.findByRole('dialog');

      getHotShards.mockResolvedValue([hotShard(replaced())]);
      await act(async () => {
        await client.invalidateQueries();
      });
      await waitFor(() =>
        expect(within(dialog).getByRole('button', { name: 'Start the migration' })).toBeDisabled(),
      );
      expect(dialog).toHaveTextContent('2000');
      expect(dialog).not.toHaveTextContent('5000');

      fireEvent.click(within(dialog).getByRole('button', { name: 'Review the new plan' }));
      const reviewed = await screen.findByRole('dialog');
      expect(reviewed).toHaveTextContent('5000');
      expect(reviewed).not.toHaveTextContent('2000');
      fireEvent.click(within(reviewed).getByRole('button', { name: 'Start the migration' }));

      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(runRebalance).toHaveBeenCalledTimes(1);
      expect(runRebalance).toHaveBeenCalledWith(SOURCE, [
        { targetShardId: TARGET, ranges: [[5000, 6000]] },
      ]);
    });

    it('offers the new plan once the server says the plan changed', async () => {
      runRebalance.mockRejectedValue(new ApiError('Conflict', 409, { reason: 'plan_changed' }));
      await show([hotShard(runnable())]);
      fireEvent.click(within(await panel()).getByRole('button', { name: 'Run this plan' }));
      const dialog = await screen.findByRole('dialog');

      getHotShards.mockResolvedValue([hotShard(replaced())]);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Start the migration' }));

      expect(await within(dialog).findByRole('alert')).toHaveTextContent(
        'The suggestion changed since you opened it. Review the new one.',
      );
      expect(runRebalance).toHaveBeenCalledWith(SOURCE, [
        { targetShardId: TARGET, ranges: [[2000, 2410]] },
      ]);
      await waitFor(() =>
        expect(within(dialog).getByRole('button', { name: 'Start the migration' })).toBeDisabled(),
      );

      fireEvent.click(within(dialog).getByRole('button', { name: 'Review the new plan' }));
      const reviewed = await screen.findByRole('dialog');
      expect(reviewed).toHaveTextContent('5000');
      expect(within(reviewed).queryByRole('alert')).toBeNull();
      expect(within(reviewed).getByRole('button', { name: 'Start the migration' })).toBeEnabled();
    });

    it('says why the monitor refused and keeps the dialog open', async () => {
      runRebalance.mockRejectedValue(new ApiError('Conflict', 409, { reason: 'slots_moved' }));
      await show([hotShard(runnable())]);
      fireEvent.click(within(await panel()).getByRole('button', { name: 'Run this plan' }));
      const dialog = await screen.findByRole('dialog');

      fireEvent.click(within(dialog).getByRole('button', { name: 'Start the migration' }));

      expect(await within(dialog).findByRole('alert')).toHaveTextContent(
        'The hot shard no longer owns these slots. A new suggestion follows.',
      );
    });

    it('shows the server error when MIGRATESLOTS fails', async () => {
      runRebalance.mockRejectedValue(
        new ApiError('Bad Gateway', 502, { message: 'NOPERM this user has no permissions' }),
      );
      await show([hotShard(runnable())]);
      fireEvent.click(within(await panel()).getByRole('button', { name: 'Run this plan' }));
      const dialog = await screen.findByRole('dialog');

      getHotShards.mockResolvedValue([
        hotShard(plan({ execution: { available: false, blockedBy: 'server_refused' } })),
      ]);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Start the migration' }));

      expect(await within(dialog).findByRole('alert')).toHaveTextContent(
        'NOPERM this user has no permissions',
      );
      await waitFor(() =>
        expect(within(dialog).getByRole('button', { name: 'Start the migration' })).toBeDisabled(),
      );

      fireEvent.click(within(dialog).getByRole('button', { name: 'Keep the plan' }));

      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      const region = await panel();
      expect(within(region).queryByRole('button', { name: 'Run this plan' })).toBeNull();
      expect(region).toHaveTextContent('The server refused the last start of this plan.');
    });

    it('keeps the dialog and its error when the suggestion turns into no plan', async () => {
      runRebalance.mockRejectedValue(
        new ApiError('Bad Gateway', 502, {
          message: 'CLUSTER MIGRATESLOTS did not answer within 2000ms; the migration may still have started',
        }),
      );
      const client = await show([hotShard(runnable())]);
      fireEvent.click(within(await panel()).getByRole('button', { name: 'Run this plan' }));
      const dialog = await screen.findByRole('dialog');

      getHotShards.mockResolvedValue([hotShard(noPlan('migration_running'))]);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Start the migration' }));

      expect(await within(dialog).findByRole('alert')).toHaveTextContent(
        'the migration may still have started',
      );
      await act(async () => {
        await client.invalidateQueries();
      });
      expect(screen.getByRole('dialog')).toHaveTextContent('the migration may still have started');
      expect(within(dialog).getByRole('button', { name: 'Start the migration' })).toBeDisabled();

      fireEvent.click(within(dialog).getByRole('button', { name: 'Keep the plan' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    });

    it('says why Start is off when the plan is held back while the dialog is open', async () => {
      const client = await show([hotShard(runnable())]);
      fireEvent.click(within(await panel()).getByRole('button', { name: 'Run this plan' }));
      const dialog = await screen.findByRole('dialog');

      getHotShards.mockResolvedValue([
        hotShard(plan({ execution: { available: false, blockedBy: 'migration_running' } })),
      ]);
      await act(async () => {
        await client.invalidateQueries();
      });

      await waitFor(() =>
        expect(dialog).toHaveTextContent('A slot migration is running. A plan can run once it ends.'),
      );
      expect(within(dialog).getByRole('button', { name: 'Start the migration' })).toBeDisabled();
    });

    it('says there is nothing to run once the suggestion is gone', async () => {
      const client = await show([hotShard(runnable())]);
      fireEvent.click(within(await panel()).getByRole('button', { name: 'Run this plan' }));
      const dialog = await screen.findByRole('dialog');

      getHotShards.mockResolvedValue([hotShard(noPlan('settling'))]);
      await act(async () => {
        await client.invalidateQueries();
      });

      await waitFor(() => expect(dialog).toHaveTextContent('There is no suggestion to run any more.'));
      expect(within(dialog).getByRole('button', { name: 'Start the migration' })).toBeDisabled();
    });

    it('keeps the suggestion and its Start through a failed poll', async () => {
      const client = await show([hotShard(runnable())]);
      fireEvent.click(within(await panel()).getByRole('button', { name: 'Run this plan' }));
      const dialog = await screen.findByRole('dialog');

      getHotShards.mockRejectedValue(new Error('socket hang up'));
      await act(async () => {
        await client.invalidateQueries();
      });

      expect(
        await screen.findByRole('region', { name: /hot shard 3f2a9c1e/i, hidden: true }),
      ).toHaveTextContent('2000');
      expect(dialog).not.toHaveTextContent('There is no suggestion to run any more.');
      expect(within(dialog).getByRole('button', { name: 'Start the migration' })).toBeEnabled();
    });

    const fork = {
      kind: 'fork' as const,
      scope: 'source' as const,
      nodeId: SOURCE,
      detail: '10.0.0.1:6379 is saving to disk in a fork.',
    };
    const coverage = {
      kind: 'coverage' as const,
      scope: 'target' as const,
      nodeId: TARGET,
      detail: 'The monitor does not connect to 10.0.0.4:6379.',
    };

    it('says the plan would run now and lists the warnings of the gate', async () => {
      await show([
        hotShard(
          plan({
            execution: { available: true },
            gate: { allowed: true, blockers: [], warnings: [coverage] },
          }),
        ),
      ]);

      const region = await panel();
      expect(region).toHaveTextContent('Would run now.');
      expect(within(region).getByRole('list', { name: 'Placement warnings' })).toHaveTextContent(
        coverage.detail,
      );
      expect(within(region).getByRole('button', { name: 'Run this plan' })).toBeEnabled();

      fireEvent.click(within(region).getByRole('button', { name: 'Run this plan' }));
      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByRole('list', { name: 'Placement warnings' })).toHaveTextContent(
        coverage.detail,
      );
    });

    it('lists what the plan waits for while the gate blocks it', async () => {
      await show([
        hotShard(
          plan({
            execution: { available: false, blockedBy: 'gate' },
            gate: { allowed: false, blockers: [fork], warnings: [] },
          }),
        ),
      ]);

      const region = await panel();
      expect(within(region).queryByRole('button', { name: 'Run this plan' })).toBeNull();
      expect(region).toHaveTextContent('Waits for:');
      expect(within(region).getByRole('list', { name: 'Placement blockers' })).toHaveTextContent(
        fork.detail,
      );
      expect(region).not.toHaveTextContent('Would run now.');
    });

    it('names the blockers when the server refuses the start on the gate', async () => {
      runRebalance.mockRejectedValue(
        new ApiError('Forbidden', 403, { blockedBy: 'gate', blockers: [fork] }),
      );
      await show([hotShard(runnable())]);
      fireEvent.click(within(await panel()).getByRole('button', { name: 'Run this plan' }));
      const dialog = await screen.findByRole('dialog');
      getHotShards.mockResolvedValue([
        hotShard(
          plan({
            execution: { available: false, blockedBy: 'gate' },
            gate: { allowed: false, blockers: [fork], warnings: [] },
          }),
        ),
      ]);

      fireEvent.click(within(dialog).getByRole('button', { name: 'Start the migration' }));

      expect(await within(dialog).findByRole('alert')).toHaveTextContent(
        `Waits for: ${fork.detail}`,
      );
    });

    const blockedBy = (...blockers: PlacementBlocker[]) =>
      hotShard(
        plan({
          execution: { available: false, blockedBy: 'gate' },
          gate: { allowed: false, blockers, warnings: [] },
        }),
      );

    it('calls a gate refusal the last start once a later verdict allows the plan', async () => {
      runRebalance.mockRejectedValue(
        new ApiError('Forbidden', 403, { blockedBy: 'gate', blockers: [fork] }),
      );
      const client = await show([hotShard(runnable())]);
      fireEvent.click(within(await panel()).getByRole('button', { name: 'Run this plan' }));
      const dialog = await screen.findByRole('dialog');
      getHotShards.mockResolvedValue([blockedBy(fork)]);

      fireEvent.click(within(dialog).getByRole('button', { name: 'Start the migration' }));

      expect(await within(dialog).findByRole('alert')).toHaveTextContent(
        `Waits for: ${fork.detail}`,
      );
      expect(within(dialog).getByRole('button', { name: 'Start the migration' })).toBeDisabled();

      getHotShards.mockResolvedValue([hotShard(runnable())]);
      await act(async () => {
        await client.invalidateQueries();
      });

      await waitFor(() =>
        expect(within(dialog).getByRole('alert')).toHaveTextContent(
          `The last start waited for: ${fork.detail} The safety checks allow it now.`,
        ),
      );
      expect(within(dialog).getByRole('alert')).not.toHaveTextContent(/^Waits for/);
      expect(within(dialog).getByRole('button', { name: 'Start the migration' })).toBeEnabled();
    });

    it('says nothing of the checks allowing a refused start until a later verdict lands', async () => {
      runRebalance.mockRejectedValue(
        new ApiError('Forbidden', 403, { blockedBy: 'gate', blockers: [fork] }),
      );
      await show([hotShard(runnable())]);
      fireEvent.click(within(await panel()).getByRole('button', { name: 'Run this plan' }));
      const dialog = await screen.findByRole('dialog');
      let land: (shards: HotShardDetail[]) => void = () => undefined;
      getHotShards.mockImplementation(() => new Promise((resolve) => (land = resolve)));

      fireEvent.click(within(dialog).getByRole('button', { name: 'Start the migration' }));

      const alert = await within(dialog).findByRole('alert');
      expect(alert.textContent).toBe(`The last start waited for: ${fork.detail}`);

      await act(async () => land([hotShard(runnable())]));

      await waitFor(() =>
        expect(within(dialog).getByRole('alert').textContent).toBe(
          `The last start waited for: ${fork.detail} The safety checks allow it now.`,
        ),
      );
    });

    it('calls a gate refusal the last start once a later verdict waits for something else', async () => {
      const failover = {
        kind: 'failover' as const,
        scope: 'target' as const,
        nodeId: TARGET,
        detail: '10.0.0.4:6379 is failing over.',
      };
      runRebalance.mockRejectedValue(
        new ApiError('Forbidden', 403, { blockedBy: 'gate', blockers: [fork] }),
      );
      await show([hotShard(runnable())]);
      fireEvent.click(within(await panel()).getByRole('button', { name: 'Run this plan' }));
      const dialog = await screen.findByRole('dialog');
      getHotShards.mockResolvedValue([blockedBy(failover)]);

      fireEvent.click(within(dialog).getByRole('button', { name: 'Start the migration' }));

      const alert = await within(dialog).findByRole('alert');
      expect(alert.textContent).toBe(`The last start waited for: ${fork.detail}`);
      expect(within(dialog).getAllByText(/^Waits for:/)).toHaveLength(1);
      expect(within(dialog).getByText(`Waits for: ${failover.detail}`)).toBeInTheDocument();
    });

    it('shows the latest gate warnings while the moves still match', async () => {
      const client = await show([hotShard(runnable())]);
      fireEvent.click(within(await panel()).getByRole('button', { name: 'Run this plan' }));
      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).queryByRole('list', { name: 'Placement warnings' })).toBeNull();

      getHotShards.mockResolvedValue([
        hotShard(
          plan({
            execution: { available: true },
            gate: { allowed: true, blockers: [], warnings: [coverage] },
          }),
        ),
      ]);
      await act(async () => {
        await client.invalidateQueries();
      });

      expect(
        await within(dialog).findByRole('list', { name: 'Placement warnings' }),
      ).toHaveTextContent(coverage.detail);
    });

    it('keeps the gate warnings of the plan the dialog shows once the plan is replaced', async () => {
      const elsewhere = { ...coverage, detail: 'The monitor does not connect to 10.0.0.9:6379.' };
      const client = await show([
        hotShard(
          plan({
            execution: { available: true },
            gate: { allowed: true, blockers: [], warnings: [coverage] },
          }),
        ),
      ]);
      fireEvent.click(within(await panel()).getByRole('button', { name: 'Run this plan' }));
      const dialog = await screen.findByRole('dialog');

      getHotShards.mockResolvedValue([
        hotShard(
          plan({
            execution: { available: true },
            moves: [{ ...plan().moves[0], ranges: [[5000, 6000]] }],
            gate: { allowed: true, blockers: [], warnings: [elsewhere] },
          }),
        ),
      ]);
      await act(async () => {
        await client.invalidateQueries();
      });

      await within(dialog).findByRole('button', { name: 'Review the new plan' });
      const warnings = within(dialog).getByRole('list', { name: 'Placement warnings' });
      expect(warnings).toHaveTextContent(coverage.detail);
      expect(warnings).not.toHaveTextContent(elsewhere.detail);
    });

    it('says a running migration holds the plan back', async () => {
      await show([hotShard(plan({ execution: { available: false, blockedBy: 'migration_running' } }))]);

      const region = await panel();
      expect(within(region).queryByRole('button', { name: 'Run this plan' })).toBeNull();
      expect(region).toHaveTextContent('A slot migration is running. A plan can run once it ends.');
    });

    it('offers no run to a read-only member', async () => {
      canMutate.mockReturnValue(false);
      await show([hotShard(runnable())]);

      const region = await panel();
      expect(within(region).queryByRole('button', { name: 'Run this plan' })).toBeNull();
      expect(region).toHaveTextContent('BetterDB does not run it.');
    });

    it('shows a read-only member the safety checks without a run button', async () => {
      canMutate.mockReturnValue(false);
      await show([
        hotShard(
          plan({
            execution: { available: false, blockedBy: 'gate' },
            gate: { allowed: false, blockers: [fork], warnings: [coverage] },
          }),
        ),
      ]);

      const blocked = await panel();
      expect(within(blocked).getByRole('list', { name: 'Placement blockers' })).toHaveTextContent(
        fork.detail,
      );
      expect(within(blocked).getByRole('list', { name: 'Placement warnings' })).toHaveTextContent(
        coverage.detail,
      );
      cleanup();

      await show([
        hotShard(
          plan({
            execution: { available: true },
            gate: { allowed: true, blockers: [], warnings: [coverage] },
          }),
        ),
      ]);

      const runnable = await panel();
      expect(within(runnable).getByRole('list', { name: 'Placement warnings' })).toHaveTextContent(
        coverage.detail,
      );
      expect(within(runnable).queryByRole('button', { name: 'Run this plan' })).toBeNull();
    });

    it('says how to turn running on for a Valkey 9 plan', async () => {
      await show([hotShard(plan({ execution: { available: false, blockedBy: 'flag_off' } }))]);

      const region = await panel();
      expect(within(region).queryByRole('button', { name: 'Run this plan' })).toBeNull();
      expect(region).toHaveTextContent('BETTERDB_SLOT_MIGRATION=true');
    });

    it('says nothing more for a plan without a Valkey 9 command', async () => {
      await show([
        hotShard(
          plan({
            support: 'none',
            commands: [],
            execution: { available: false, blockedBy: 'flag_off' },
          }),
        ),
      ]);

      expect(await panel()).not.toHaveTextContent('BETTERDB_SLOT_MIGRATION');
    });
  });

  it('says which slots to move and where', async () => {
    await show([hotShard(plan())]);

    const region = await panel();
    expect(region).toHaveTextContent('Suggested rebalance for hot shard 3f2a9c1e at 10.0.0.1:6379');
    expect(region).toHaveTextContent(
      "Move slots 2000-2410 (411 slots, 28% of this shard's CPU, about 48k keys) to shard 9c4e1b7a at 10.0.0.3:6379.",
    );
  });

  it('labels a plan that brings the shard back under the line', async () => {
    await show([hotShard(plan())]);

    const region = await panel();
    expect(within(region).getByText('Resolves')).toBeInTheDocument();
    expect(region).toHaveTextContent('This brings the shard from 3.1x to 1.19x the median.');
  });

  it('labels a plan that only frees room', async () => {
    const rows = plan().projection;
    rows[0] = { ...rows[0], after: { cpuUsecPerSecond: 668_000, share: 0.44, ratio: 2.2 } };
    await show([hotShard(plan({ effect: 'headroom', projection: rows }))]);

    const region = await panel();
    expect(within(region).getByText('Headroom')).toBeInTheDocument();
    expect(region).toHaveTextContent(
      "This frees 28% of the shard's CPU. The shard stays at 2.2x the median, but the load that stays has more of the node to itself.",
    );
  });

  it('writes one slot as a slot and lists several ranges', async () => {
    const move = plan().moves[0];
    await show([
      hotShard(
        plan({
          moves: [
            {
              ...move,
              ranges: [
                [7, 7],
                [100, 180],
              ],
              slotCount: 82,
              keyCount: 950,
            },
          ],
        }),
      ),
    ]);

    expect(await panel()).toHaveTextContent(
      "Move slots 7 and 100-180 (82 slots, 28% of this shard's CPU, about 950 keys) to shard",
    );
  });

  it('shows the load of the hot shard and its targets before and after', async () => {
    await show([hotShard(plan())]);

    const table = within(await panel()).getByRole('table');
    const rows = within(table).getAllByRole('row');
    expect(rows).toHaveLength(3);
    expect(rows[1]).toHaveTextContent('3f2a9c1e');
    expect(rows[1]).toHaveTextContent('Hot shard');
    expect(rows[1]).toHaveTextContent('93% → 67%');
    expect(rows[1]).toHaveTextContent('61% → 44%');
    expect(rows[1]).toHaveTextContent('3.1x → 1.19x');
    expect(rows[2]).toHaveTextContent('9c4e1b7a');
    expect(rows[2]).toHaveTextContent('Target');
    expect(rows[2]).toHaveTextContent('30% → 56%');
    expect(await panel()).toHaveTextContent(
      'The 1 other shard keeps its load. The median goes from 30% to 56% of a core.',
    );
  });

  it('names the slots that stay', async () => {
    await show([
      hotShard(
        plan({
          pinnedSlots: [
            { slot: 1234, shareOfShard: 0.62 },
            { slot: 90, shareOfShard: 0.07 },
          ],
        }),
      ),
    ]);

    expect(await panel()).toHaveTextContent(
      "Not moved: slot 1234 (62% of this shard's CPU) and slot 90 (7%).",
    );
  });

  it('lists every warning in plain words', async () => {
    await show([
      hotShard(
        plan({
          warnings: [
            { code: 'source_fork', shardId: SOURCE },
            { code: 'fewer_replicas', shardId: TARGET },
            { code: 'target_memory', shardId: TARGET, memoryShare: 0.874 },
            { code: 'memory_unknown', shardId: TARGET },
            { code: 'memory_unlimited', shardId: TARGET },
          ],
        }),
      ),
    ]);

    const items = within(within(await panel()).getByRole('list', { name: 'Warnings' }))
      .getAllByRole('listitem')
      .map((item) => item.textContent);
    expect(items).toEqual([
      'The hot shard forks to send the slots, while it is the busiest node.',
      'Shard 9c4e1b7a has fewer replicas than the hot shard.',
      'Shard 9c4e1b7a would be at about 87% of its memory limit after the move.',
      'The memory room of shard 9c4e1b7a is not known.',
      'Shard 9c4e1b7a has no maxmemory limit, so BetterDB cannot check that the moved keys fit.',
    ]);
  });

  it('gives the Valkey command with the node to run it on, and copies it', async () => {
    await show([hotShard(plan())]);

    const region = await panel();
    expect(region).toHaveTextContent(
      'Run this on the hot shard (10.0.0.1:6379). The server starts all of the moves or none.',
    );
    expect(region).toHaveTextContent(MIGRATESLOTS);
    expect(region).toHaveTextContent('BetterDB does not run it.');

    fireEvent.click(within(region).getByRole('button', { name: 'Copy command' }));

    expect(copyToClipboard).toHaveBeenCalledWith(MIGRATESLOTS);
    expect(await within(region).findByRole('button', { name: 'Copied' })).toBeInTheDocument();
  });

  it('gives one Redis command per target', async () => {
    await show([
      hotShard(
        plan({
          support: 'redis_atomic',
          commands: [
            { nodeAddr: '10.0.0.3:6379', text: 'CLUSTER MIGRATION IMPORT 2000 2200' },
            { nodeAddr: '10.0.0.4:6379', text: 'CLUSTER MIGRATION IMPORT 2201 2410' },
          ],
        }),
      ),
    ]);

    const region = await panel();
    expect(region).toHaveTextContent('Run each command on its target shard.');
    expect(region).toHaveTextContent('On 10.0.0.3:6379');
    expect(region).toHaveTextContent('On 10.0.0.4:6379');

    fireEvent.click(within(region).getAllByRole('button', { name: 'Copy command' })[1]);

    expect(copyToClipboard).toHaveBeenCalledWith('CLUSTER MIGRATION IMPORT 2201 2410');
  });

  it.each([
    [
      'none',
      'This server version has no single command that moves slots: that needs Valkey 9.0 or Redis 8.4 on every shard of the plan.',
    ],
    [
      'provider_managed',
      "Slot commands are not supported on this managed service. Use your provider's resharding with the slots above.",
    ],
    ['unknown', 'The server version could not be read, so no command is shown.'],
    [undefined, 'The server version could not be read, so no command is shown.'],
  ] as const)('explains why there is no command when support is %s', async (support, text) => {
    await show([hotShard(plan({ support, commands: [] }))]);

    const region = await panel();
    expect(region).toHaveTextContent(text);
    expect(within(region).queryByRole('button', { name: 'Copy command' })).not.toBeInTheDocument();
  });

  it.each([
    ['evil\u202egnp.exe', 'Its hottest key is "evil\\u{202e}gnp.exe".'],
    ['say "hi"\n', 'Its hottest key is "say \\"hi\\"\\x0a".'],
    ['k'.repeat(200), `Its hottest key is "${'k'.repeat(64)}…".`],
  ])('shows the name of the hot key %j safely and lets it wrap', async (key, text) => {
    await show([
      hotShard(noPlan('key_level', [{ slot: 9189, shareOfShard: 0.81 }]), {
        topKeys: [{ key, slot: 9189, freq: 255 }],
      }),
    ]);

    const region = await panel();
    const sentence = within(region).getByText(/Rebalancing will not help/);
    expect(sentence).toHaveTextContent(text);
    expect(sentence).toHaveClass('break-words');
  });

  it('says a single slot is the load and names its key', async () => {
    await show([
      hotShard(noPlan('key_level', [{ slot: 9189, shareOfShard: 0.81 }]), {
        topKeys: [
          { key: 'cart:{7}', slot: 12, freq: 250 },
          { key: 'session:global', slot: 9189, freq: 255 },
        ],
      }),
    ]);

    const region = await panel();
    expect(within(region).getByText('No plan')).toBeInTheDocument();
    expect(region).toHaveTextContent(
      'Rebalancing will not help: slot 9189 alone is 81% of this shard\'s CPU. Its hottest key is "session:global".',
    );
    const options = within(within(region).getByRole('list', { name: 'What can help' }))
      .getAllByRole('listitem')
      .map((item) => item.textContent);
    expect(options).toEqual([
      'Client-side caching for the hot keys.',
      'Reads from replicas.',
      'Splitting the hot key into several keys.',
      'Moving slot 9189 to a shard of its own (Isolate). This is advice: BetterDB does not run it.',
    ]);
    expect(within(region).queryByRole('table')).not.toBeInTheDocument();
  });

  it('advises moving each of several hot slots to a shard of its own', async () => {
    await show([
      hotShard(
        noPlan('key_level', [
          { slot: 5, shareOfShard: 0.45 },
          { slot: 9, shareOfShard: 0.41 },
        ]),
      ),
    ]);

    const options = within(within(await panel()).getByRole('list', { name: 'What can help' }))
      .getAllByRole('listitem')
      .map((item) => item.textContent);
    expect(options).toContain(
      'Moving slots 5 and 9 each to a shard of its own (Isolate). This is advice: BetterDB does not run it.',
    );
  });

  it('gives no Isolate advice when no slot stands out', async () => {
    await show([hotShard(noPlan('key_level'))]);

    expect(await panel()).not.toHaveTextContent('Isolate');
  });

  function hashTags(
    overrides: Partial<NonNullable<HotShardDetail['advice']>['hashTags']> = {},
  ): HotShardDetail['advice'] {
    return {
      hashTags: {
        tags: [],
        slotsSampled: 1,
        keyCountOutliers: [],
        keyCountOutlierFactor: 20,
        medianKeyCount: 30,
        ...overrides,
      },
    };
  }

  it('names the hash tag behind a hot slot and how to split it', async () => {
    await show([
      hotShard(noPlan('key_level', [{ slot: 9189, shareOfShard: 0.81 }]), {
        advice: hashTags({
          tags: [{ slot: 9189, tag: 'cart', share: 0.92, keysSampled: 500, keysWithTag: 460 }],
        }),
      }),
    ]);

    const advice = within(await panel()).getByText(/share the hash tag/);
    expect(advice).toHaveTextContent(
      '92% of the sampled keys in slot 9189 share the hash tag {cart}. ' +
        'Splitting that tag in the application spreads them across slots.',
    );
    expect(advice).toHaveClass('break-words');
  });

  it('shows an unsafe hash tag escaped and cut, and at most three tags', async () => {
    const tags = ['say "hi"\n', 'k'.repeat(80), 'c', 'd'].map((tag, i) => ({
      slot: i,
      tag,
      share: 1,
      keysSampled: 10,
      keysWithTag: 10,
    }));
    await show([hotShard(noPlan('key_level'), { advice: hashTags({ tags }) })]);

    const advice = within(await panel()).getByText(/share the hash tag/);
    expect(advice).toHaveTextContent('{say \\"hi\\"\\x0a}');
    expect(advice).toHaveTextContent(`{${'k'.repeat(64)}…}`);
    expect(advice).toHaveTextContent('{c}');
    expect(advice).not.toHaveTextContent('{d}');
    expect(advice).toHaveTextContent('Splitting those tags');
  });

  it('names a slot holding far more keys than the median slot', async () => {
    await show([
      hotShard(plan(), {
        advice: hashTags({ keyCountOutliers: [{ slot: 4, keyCount: 1200, ratio: 40 }] }),
      }),
    ]);

    expect(await panel()).toHaveTextContent('Slot 4 holds 1200 keys, 40x the median slot.');
  });

  it('gives the factor the advice carries for crowded slots', async () => {
    await show([
      hotShard(plan(), {
        advice: hashTags({
          keyCountOutlierFactor: 25,
          keyCountOutliers: [
            { slot: 4, keyCount: 1200, ratio: 40 },
            { slot: 2, keyCount: 750, ratio: 25 },
          ],
        }),
      }),
    ]);

    expect(await panel()).toHaveTextContent(
      'Slots 4 (1200 keys, 40x) and 2 (750 keys, 25x) each hold at least 25x the median slot.',
    );
  });

  it('says the median slot is empty instead of giving a ratio', async () => {
    await show([
      hotShard(plan(), {
        advice: hashTags({
          medianKeyCount: 0,
          keyCountOutliers: [
            { slot: 4, keyCount: 1200, ratio: null },
            { slot: 2, keyCount: 1100, ratio: null },
          ],
        }),
      }),
    ]);

    expect(await panel()).toHaveTextContent(
      'Slots 4 (1200 keys) and 2 (1100 keys) are crowded, while the median slot holds none.',
    );
  });

  it('says nothing about hash tags without a finding', async () => {
    await show([
      hotShard(noPlan('key_level'), {
        advice: hashTags({ note: 'the monitoring user may not run CLUSTER GETKEYSINSLOT' }),
      }),
    ]);

    const region = await panel();
    expect(region).not.toHaveTextContent('hash tag');
    expect(region).not.toHaveTextContent('GETKEYSINSLOT');
  });

  it('hides plans in Observe mode', async () => {
    await show([hotShard(plan({ execution: { available: true } }))], { mode: 'observe' });

    await waitFor(() => expect(getHotShards).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByRole('region', { name: /hot shard 3f2a9c1e/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Run this plan' })).not.toBeInTheDocument();
  });

  it('keeps the advice for a shard without a plan in Observe mode', async () => {
    await show([hotShard(noPlan('key_level', [{ slot: 9189, shareOfShard: 0.81 }]))], {
      mode: 'observe',
    });

    expect(await panel()).toHaveTextContent('Rebalancing will not help');
  });

  it('shows the plan and its run button in Recommend mode', async () => {
    await show([hotShard(plan({ execution: { available: true } }))], { mode: 'recommend' });

    const region = await panel();
    expect(within(region).getByRole('table')).toBeInTheDocument();
    expect(within(region).getByRole('button', { name: 'Run this plan' })).toBeInTheDocument();
  });

  it('shows the plan without its run button when running is held back', async () => {
    await show([hotShard(plan({ execution: { available: true } }))], { runnable: false });

    const region = await panel();
    expect(within(region).getByRole('table')).toBeInTheDocument();
    expect(region).toHaveTextContent('BetterDB does not run it.');
    expect(within(region).queryByRole('button', { name: 'Run this plan' })).toBeNull();
  });

  it('says several slots are the load when no single one is', async () => {
    await show([
      hotShard(
        noPlan('key_level', [
          { slot: 5, shareOfShard: 0.45 },
          { slot: 9, shareOfShard: 0.41 },
        ]),
      ),
    ]);

    expect(await panel()).toHaveTextContent(
      "Rebalancing will not help: slots 5 and 9 are 86% of this shard's CPU.",
    );
  });

  it('says the load is at the key level when no slot stands out', async () => {
    await show([hotShard(noPlan('key_level'))]);

    expect(await panel()).toHaveTextContent(
      "Rebalancing will not help: the slots that can move carry too little of this shard's CPU.",
    );
  });

  it.each([
    ['cluster_hot', 'No other shard has room for this load. See the scaling recommendation for this cluster.'],
    [
      'too_many_targets',
      'This load would have to be spread over too many shards for one suggestion.',
    ],
    ['no_target', 'No other primary can take slots.'],
    ['source_excluded', 'The placement policy excludes this shard, so no slots move off it.'],
    [
      'unhealthy_node',
      'A primary that owns slots is failed or suspect. A suggestion comes back when it is healthy again.',
    ],
    [
      'migration_running',
      'A slot migration is running, or the monitor could not ask every primary whether one is. A suggestion comes back when no migration is running and every primary answers.',
    ],
    ['settling', 'Slots changed owner and the load is still being measured.'],
    [
      'slots_scattered',
      "This shard's slots are too scattered to move enough load in a few ranges.",
    ],
  ] as const)('gives one plain reason for %s', async (reason, text) => {
    await show([hotShard(noPlan(reason))]);

    const region = await panel();
    expect(within(region).getByText('No plan')).toBeInTheDocument();
    expect(region).toHaveTextContent(text);
  });

  it.each([
    [
      [{ shardId: OTHER, nodeAddr: '10.0.0.2:6379' }],
      "The suggestion for 10.0.0.2:6379 already brings this shard's load near the median. Apply that one first.",
    ],
    [
      [
        { shardId: OTHER, nodeAddr: '10.0.0.2:6379' },
        { shardId: TARGET, nodeAddr: '10.0.0.3:6379' },
      ],
      "The suggestions for 10.0.0.2:6379 and 10.0.0.3:6379 already bring this shard's load near the median. Apply those first.",
    ],
    [
      undefined,
      "The suggestion for another hot shard already brings this shard's load near the median. Apply that one first.",
    ],
  ])(
    'names the suggestion that covers a hot shard with no plan of its own',
    async (coveredBy, text) => {
      await show([hotShard({ ...noPlan('covered_by_other_plan'), coveredBy })]);

      const region = await panel();
      expect(within(region).getByText('No plan')).toBeInTheDocument();
      expect(region).toHaveTextContent(text);
    },
  );

  it.each([
    [
      [{ shardId: OTHER, nodeAddr: '10.0.0.2:6379' }],
      'No move from this shard fits next to the suggestion for 10.0.0.2:6379. Apply that one first.',
    ],
    [
      [
        { shardId: OTHER, nodeAddr: '10.0.0.2:6379' },
        { shardId: TARGET, nodeAddr: '10.0.0.3:6379' },
      ],
      'No move from this shard fits next to the suggestions for 10.0.0.2:6379 and 10.0.0.3:6379. Apply those first.',
    ],
    [
      undefined,
      'No move from this shard fits next to the suggestion for another hot shard. Apply that one first.',
    ],
  ])(
    'names the suggestion that leaves a hot shard no plan that fits',
    async (conflictsWith, text) => {
      await show([hotShard({ ...noPlan('conflicts_with_other_plan'), conflictsWith })]);

      const region = await panel();
      expect(within(region).getByText('No plan')).toBeInTheDocument();
      expect(region).toHaveTextContent(text);
    },
  );

  it('shows one panel per open hot shard', async () => {
    await show(
      [
        hotShard(plan()),
        hotShard(noPlan('settling'), {
          eventId: 'evt-2',
          shardId: OTHER,
          nodeAddr: '10.0.0.2:6379',
        }),
      ],
      { events: [EVENT, { ...EVENT, id: 'evt-2' }] },
    );

    expect(await screen.findAllByRole('region')).toHaveLength(2);
  });

  it('says which earlier suggestions the numbers of a later one count as applied', async () => {
    const later = plan({ sourceShardId: OTHER, plannedAfter: [SOURCE] });
    await show(
      [
        hotShard(plan()),
        hotShard(later, { eventId: 'evt-2', shardId: OTHER, nodeAddr: '10.0.0.2:6379' }),
      ],
      { events: [EVENT, { ...EVENT, id: 'evt-2' }] },
    );

    const sentence = 'These numbers count the suggestion for 10.0.0.1:6379 as applied.';
    const second = await screen.findByRole('region', { name: /hot shard 5d6e7f80/i });
    expect(within(second).getByText(sentence)).toBeInTheDocument();
    expect(within(await panel()).queryByText(/as applied/)).not.toBeInTheDocument();
  });

  it('names every earlier suggestion, by shard ID when it has no address', async () => {
    await show([hotShard(plan({ plannedAfter: [OTHER, 'a'.repeat(40)] }))]);

    expect(
      within(await panel()).getByText(
        'These numbers count the suggestions for 10.0.0.2:6379 and aaaaaaaa as applied.',
      ),
    ).toBeInTheDocument();
  });

  it('shows nothing for a shard whose suggestion is not computed yet', async () => {
    await show([hotShard(undefined)]);

    await waitFor(() => expect(getHotShards).toHaveBeenCalled());
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
  });

  it('shows nothing for a shard whose event is no longer open', async () => {
    await show([hotShard(plan(), { eventId: 'evt-old' })]);

    await waitFor(() => expect(getHotShards).toHaveBeenCalled());
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
  });

  it('asks for nothing when no hot shard is open', async () => {
    await show([hotShard(plan())], { events: [] });

    await waitFor(() => expect(getAnomalyEvents).toHaveBeenCalled());
    expect(getHotShards).not.toHaveBeenCalled();
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
  });

  it('shows nothing when the hot shards cannot be read', async () => {
    await show(new Error('boom'));

    await waitFor(() => expect(getHotShards).toHaveBeenCalled());
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
  });

  it('shows nothing without a connection', async () => {
    await show([hotShard(plan())], { connected: false });

    expect(getAnomalyEvents).not.toHaveBeenCalled();
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
  });
});
