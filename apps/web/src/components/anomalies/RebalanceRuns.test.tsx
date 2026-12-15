import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import type { RebalanceRun } from '../../types/anomaly';

const { getRebalanceRuns, getRebalanceRunHistory, cancelRebalance, canMutate } = vi.hoisted(() => ({
  getRebalanceRuns: vi.fn(),
  getRebalanceRunHistory: vi.fn(),
  cancelRebalance: vi.fn(),
  canMutate: vi.fn(() => true),
}));

vi.mock('../../api/metrics', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/metrics')>();
  return {
    ...actual,
    metricsApi: { getRebalanceRuns, getRebalanceRunHistory, cancelRebalance },
  };
});
vi.mock('../../hooks/useCanMutate', () => ({ useCanMutate: canMutate }));

import { ApiError } from '../../api/client';
import { RebalanceRuns } from './RebalanceRuns';
import { runsPollMs } from './anomaly-display';

const SOURCE = '3f2a9c1e77aa5d0c9b1e4f6a8c2d0e1f3a5b7c9d';
const TARGET = '9c4e1b7a2d5f8036a1c3e5f7092b4d6f8a0c2e4b';

function run(overrides: Partial<RebalanceRun> = {}): RebalanceRun {
  return {
    sourceShardId: SOURCE,
    sourceAddr: '10.0.0.1:6379',
    startedBy: { userId: 'u1', email: 'admin@example.com' },
    startedAt: 1_000,
    projectedRatio: 1.19,
    jobs: [
      {
        targetShardId: TARGET,
        targetAddr: '10.0.0.3:6379',
        ranges: [
          [2000, 2410],
          [2500, 2500],
        ],
        state: 'running',
        jobName: 'job-1',
        phase: 'snapshotting',
      },
    ],
    state: 'running',
    ...overrides,
  };
}

async function show(runs: RebalanceRun[], { showHistory = false } = {}): Promise<QueryClient> {
  getRebalanceRuns.mockResolvedValue(runs);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <RebalanceRuns connectionId="conn-1" showHistory={showHistory} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await act(async () => {
    await client.invalidateQueries();
  });
  return client;
}

const panel = () => screen.findByRole('region', { name: /slot rebalance from shard 3f2a9c1e/i });

describe('RebalanceRuns', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    canMutate.mockReturnValue(true);
  });

  it('shows the date a run started when it did not start today', async () => {
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    yesterday.setHours(23, 30, 0, 0);
    await show([run({ startedAt: yesterday.getTime() })]);

    const region = await panel();
    const day = yesterday.toLocaleDateString([], { month: 'short', day: 'numeric' });
    const time = yesterday.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    expect(region).toHaveTextContent(`by admin@example.com at ${day}, ${time}.`);
  });

  it('shows only the time a run started when it started today', async () => {
    const today = new Date();
    today.setHours(0, 5, 0, 0);
    await show([run({ startedAt: today.getTime() })]);

    const region = await panel();
    const time = today.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    expect(region).toHaveTextContent(`by admin@example.com at ${time}.`);
  });

  it('shows who started a running migration and how far each job is', async () => {
    await show([run()]);

    const region = await panel();
    expect(within(region).getByText('Running')).toBeInTheDocument();
    expect(region).toHaveTextContent('Started from BetterDB by admin@example.com');
    expect(region).toHaveTextContent('Slots 2000-2410, 2500 to 10.0.0.3:6379: running (snapshotting).');
  });

  it('compares the projected and measured ratio once the slots moved', async () => {
    const done = { ...run().jobs[0], state: 'succeeded' as const };
    await show([
      run({
        state: 'succeeded',
        endedAt: 5_000,
        jobs: [done],
        outcome: { projectedRatio: 1.19, actualRatio: 1.31, measuredAt: 70_000 },
      }),
    ]);

    const region = await panel();
    expect(within(region).getByText('Done')).toBeInTheDocument();
    expect(region).toHaveTextContent('Projected 1.19x the median for the hot shard; measured 1.31x.');
    expect(within(region).queryByRole('button', { name: 'Cancel' })).toBeNull();
  });

  it('says the load is still being measured right after the move', async () => {
    await show([run({ state: 'succeeded', endedAt: 5_000, jobs: [{ ...run().jobs[0], state: 'succeeded' }] })]);

    expect(await panel()).toHaveTextContent('Measuring the load now that the slots have moved.');
  });

  it('says when the load after the move could not be measured', async () => {
    await show([
      run({
        state: 'succeeded',
        endedAt: 5_000,
        jobs: [{ ...run().jobs[0], state: 'succeeded' }],
        outcomeUnavailable: true,
      }),
    ]);

    const region = await panel();
    expect(region).toHaveTextContent('The load after the move could not be measured.');
    expect(region).not.toHaveTextContent('Measuring the load');
  });

  it.each([
    ['no_samples', 'Could not be judged: too few node reads in the window.'],
    ['node_unlisted', 'Could not be judged: a node of the move left the cluster.'],
    ['cluster_moved', 'Could not be judged: the load of the shards outside the move changed.'],
  ] as const)('says why a move could not be judged (%s)', async (reason, text) => {
    await show([
      run({
        state: 'succeeded',
        endedAt: 5_000,
        jobs: [{ ...run().jobs[0], state: 'succeeded' }],
        outcomeUnavailable: true,
        verdict: 'inconclusive',
        verdictReason: reason,
      }),
    ]);

    const region = await panel();
    expect(region).toHaveTextContent(text);
    expect(region).not.toHaveTextContent('Projected');
  });

  it('says a move made things worse and was kept', async () => {
    await show([
      run({
        state: 'succeeded',
        endedAt: 5_000,
        jobs: [{ ...run().jobs[0], state: 'succeeded' }],
        verdict: 'worse',
      }),
    ]);

    const region = await panel();
    expect(region).toHaveTextContent('Made things worse; kept because automatic rollback is off.');
    expect(region).not.toHaveTextContent('Projected');
  });

  it('does not say a worse move was kept once a rollback of it was requested', async () => {
    await show([
      run({
        state: 'succeeded',
        endedAt: 5_000,
        jobs: [{ ...run().jobs[0], state: 'succeeded' }],
        verdict: 'worse',
        rollbackRequested: true,
      }),
    ]);

    const region = await panel();
    expect(region).toHaveTextContent('Made things worse; a rollback was requested.');
    expect(region).not.toHaveTextContent('kept');
  });

  it('shows a move that is rolling back without a cancel', async () => {
    await show([
      run({
        state: 'rolling_back',
        jobs: [{ ...run().jobs[0], state: 'succeeded' }],
        verdict: 'worse',
        rollbackRequested: true,
        rollback: 'running',
      }),
    ]);

    const region = await panel();
    expect(within(region).getByText('Rolling back')).toBeInTheDocument();
    expect(region).toHaveTextContent('Made things worse; moving the slots back.');
    expect(within(region).queryByRole('button', { name: 'Cancel' })).toBeNull();
  });

  it.each([
    ['done', 'cancelled', 'Rolled back', 'Made things worse; rolled back.'],
    [
      'failed',
      'failed',
      'Rollback failed',
      'Made things worse; the rollback failed. The placement actions say why, and whether it can be tried again.',
    ],
    [
      'blocked',
      'failed',
      'Rollback blocked',
      'Made things worse; the rollback was blocked. The placement actions say why, and whether it can be tried again.',
    ],
  ] as const)('says how the rollback of a worse move ended when it is %s', async (rollback, state, badge, text) => {
    await show([
      run({
        state,
        endedAt: 9_000,
        jobs: [{ ...run().jobs[0], state: 'succeeded' }],
        verdict: 'worse',
        rollbackRequested: true,
        rollback,
      }),
    ]);

    const region = await panel();
    expect(within(region).getByText(badge)).toBeInTheDocument();
    expect(within(region).queryByText('Cancelled')).toBeNull();
    expect(within(region).queryByText('Failed')).toBeNull();
    expect(region).toHaveTextContent(text);
    expect(region).not.toHaveTextContent('can be retried');
  });

  const passed = { projectedRatio: 1.19, actualRatio: 1.2, measuredAt: 70_000 };

  it('shows the rollback by hand of a move that helped while it runs', async () => {
    await show([
      run({
        state: 'rolling_back',
        endedAt: 9_000,
        jobs: [{ ...run().jobs[0], state: 'succeeded' }],
        outcome: passed,
        verdict: 'pass',
        rollback: 'running',
      }),
    ]);

    const region = await panel();
    expect(within(region).getByText('Rolling back')).toBeInTheDocument();
    expect(region).toHaveTextContent('Moving the slots back.');
    expect(region).not.toHaveTextContent('Projected');
  });

  it('says a move that helped was rolled back by hand', async () => {
    await show([
      run({
        state: 'succeeded',
        endedAt: 9_000,
        jobs: [{ ...run().jobs[0], state: 'succeeded' }],
        outcome: passed,
        verdict: 'pass',
        rollback: 'done',
      }),
    ]);

    const region = await panel();
    expect(within(region).getByText('Rolled back')).toBeInTheDocument();
    expect(within(region).queryByText('Done')).toBeNull();
    expect(region).toHaveTextContent('Rolled back.');
    expect(region).not.toHaveTextContent('worse');
    expect(region).not.toHaveTextContent('Projected');
  });

  it('says a move did not help as projected', async () => {
    await show([
      run({
        state: 'succeeded',
        endedAt: 5_000,
        jobs: [{ ...run().jobs[0], state: 'succeeded' }],
        outcome: { projectedRatio: 1.19, actualRatio: 2.4, measuredAt: 70_000 },
        verdict: 'ineffective',
      }),
    ]);

    expect(await panel()).toHaveTextContent(
      "Didn't help as projected: projected 1.19x the median for the hot shard; measured 2.4x.",
    );
  });

  it('keeps the last runs and their cancel when a refresh fails', async () => {
    const client = await show([run()]);
    await panel();

    getRebalanceRuns.mockRejectedValue(new Error('Network error'));
    await act(async () => {
      await client.invalidateQueries();
    });

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not refresh the slot rebalance runs. The last state read is shown.',
    );
    expect(within(await panel()).getByRole('button', { name: /cancel/i })).toBeInTheDocument();
  });

  it('lists the steps still waiting their turn', async () => {
    const later = {
      targetShardId: 'b7d1e0f2a4c6e8a0b2d4f6a8c0e2a4b6d8f0a2c4',
      targetAddr: '10.0.0.4:6379',
      ranges: [[3000, 3100]] as Array<[number, number]>,
      state: 'planned' as const,
    };
    await show([run({ jobs: [run().jobs[0], later] })]);

    const region = await panel();
    expect(region).toHaveTextContent(
      'Slots 2000-2410, 2500 to 10.0.0.3:6379: running (snapshotting).',
    );
    expect(region).toHaveTextContent(
      'Slots 3000-3100 to 10.0.0.4:6379: waiting for the step before it to finish.',
    );
  });

  it('shows the server message of a failed job', async () => {
    await show([
      run({
        state: 'failed',
        endedAt: 5_000,
        jobs: [{ ...run().jobs[0], state: 'failed', message: 'target ran out of memory' }],
      }),
    ]);

    expect(await panel()).toHaveTextContent('failed: target ran out of memory.');
  });

  it('cancels every migration on the source after a confirm', async () => {
    cancelRebalance.mockResolvedValue(run());
    await show([run()]);

    fireEvent.click(within(await panel()).getByRole('button', { name: 'Cancel' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('It stops every slot migration on that shard');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel the migration' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(cancelRebalance).toHaveBeenCalledWith(SOURCE);
  });

  it('says so when the migration already ended', async () => {
    cancelRebalance.mockRejectedValue(new ApiError('Conflict', 409, { reason: 'not_running' }));
    await show([run()]);
    fireEvent.click(within(await panel()).getByRole('button', { name: 'Cancel' }));
    const dialog = await screen.findByRole('dialog');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel the migration' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'The migration is no longer running.',
    );
  });

  it('says the move is rolling back when the server refuses the cancel for that', async () => {
    cancelRebalance.mockRejectedValue(
      new ApiError('Conflict', 409, {
        reason: 'rolling_back',
        rollbackActionId: 'action-2',
        message: 'This move is being rolled back by placement action action-2, so nothing was cancelled.',
      }),
    );
    await show([run()]);
    fireEvent.click(within(await panel()).getByRole('button', { name: 'Cancel' }));
    const dialog = await screen.findByRole('dialog');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel the migration' }));

    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent(
      'This move is being rolled back by placement action action-2, so nothing was cancelled.',
    );
    expect(alert).not.toHaveTextContent('no longer running');
  });

  it('names the migration BetterDB did not start when it refuses to cancel', async () => {
    cancelRebalance.mockRejectedValue(
      new ApiError('Conflict', 409, { reason: 'foreign_job', jobName: 'ops-job-7' }),
    );
    await show([run()]);
    fireEvent.click(within(await panel()).getByRole('button', { name: 'Cancel' }));
    const dialog = await screen.findByRole('dialog');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel the migration' }));

    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent(
      'Migration ops-job-7 on this shard was not started by BetterDB, so BetterDB did not cancel anything.',
    );
    expect(alert).not.toHaveTextContent('no longer running');
  });

  it('says why a cancel is blocked', async () => {
    cancelRebalance.mockRejectedValue(new ApiError('Forbidden', 403, { blockedBy: 'flag_off' }));
    await show([run()]);
    fireEvent.click(within(await panel()).getByRole('button', { name: 'Cancel' }));
    const dialog = await screen.findByRole('dialog');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel the migration' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'BETTERDB_SLOT_MIGRATION=true',
    );
  });

  it('offers no cancel to a read-only member', async () => {
    canMutate.mockReturnValue(false);
    await show([run()]);

    expect(within(await panel()).queryByRole('button', { name: 'Cancel' })).toBeNull();
  });

  describe('how often it reads the runs', () => {
    const ended = { endedAt: 5_000, jobs: [{ ...run().jobs[0], state: 'succeeded' as const }] };

    it('reads every 5 seconds while a move is measured after it moved', () => {
      expect(runsPollMs([run({ state: 'succeeded', ...ended })])).toBe(5000);
    });

    it('reads every 30 seconds once a worse move is kept with automatic rollback off', () => {
      expect(runsPollMs([run({ state: 'succeeded', ...ended, verdict: 'worse' })])).toBe(30000);
    });

    it('reads every 5 seconds while a rollback runs', () => {
      expect(
        runsPollMs([run({ state: 'rolling_back', ...ended, verdict: 'pass', rollback: 'running' })]),
      ).toBe(5000);
    });
  });

  describe('history', () => {
    const toggle = () => screen.findByRole('button', { name: /slot rebalance history/i });

    it('is not offered unless asked for', async () => {
      await show([run()]);
      await panel();

      expect(screen.queryByRole('button', { name: /slot rebalance history/i })).toBeNull();
    });

    it('is closed at first and reads nothing', async () => {
      await show([], { showHistory: true });

      expect(await toggle()).toHaveAttribute('aria-expanded', 'false');
      expect(getRebalanceRunHistory).not.toHaveBeenCalled();
    });

    it('lists the stored runs with their outcome once opened', async () => {
      getRebalanceRunHistory.mockResolvedValue([
        run({
          state: 'succeeded',
          endedAt: 5_000,
          outcome: { projectedRatio: 1.19, actualRatio: 1.31, measuredAt: 70_000 },
        }),
      ]);
      await show([], { showHistory: true });

      fireEvent.click(await toggle());

      const entry = (await screen.findAllByRole('listitem'))[0];
      expect(getRebalanceRunHistory).toHaveBeenCalledTimes(1);
      expect(entry).toHaveTextContent('Shard 3f2a9c1e at 10.0.0.1:6379');
      expect(entry).toHaveTextContent('Done');
      expect(entry).toHaveTextContent(/to 10\.0\.0\.3:6379/);
      expect(entry).toHaveTextContent('Started by admin@example.com');
      expect(entry).toHaveTextContent(
        'Projected 1.19x the median for the hot shard; measured 1.31x.',
      );
      expect(within(entry).queryByRole('button')).toBeNull();
    });

    it('shows a rolled back run as rolled back, with no ratio', async () => {
      getRebalanceRunHistory.mockResolvedValue([
        run({
          state: 'succeeded',
          endedAt: 5_000,
          rollback: 'done',
          outcome: { projectedRatio: 1.19, actualRatio: 1.31, measuredAt: 70_000 },
        }),
      ]);
      await show([], { showHistory: true });
      fireEvent.click(await toggle());

      const [entry] = await screen.findAllByRole('listitem');
      expect(entry).toHaveTextContent('Rolled back');
      expect(entry).not.toHaveTextContent('Done');
      expect(entry).not.toHaveTextContent('measured 1.31x');
    });

    it('lists each target with its slots and how its job ended', async () => {
      getRebalanceRunHistory.mockResolvedValue([
        run({
          state: 'failed',
          endedAt: 5_000,
          jobs: [{ ...run().jobs[0], state: 'failed', message: 'NOPERM' }],
        }),
      ]);
      await show([], { showHistory: true });
      fireEvent.click(await toggle());

      const [entry] = await screen.findAllByRole('listitem');
      expect(entry).toHaveTextContent(/to 10\.0\.0\.3:6379: failed: NOPERM\./);
    });

    it('points to the Outcomes page for older moves', async () => {
      getRebalanceRunHistory.mockResolvedValue([]);
      await show([], { showHistory: true });
      fireEvent.click(await toggle());

      expect(await screen.findByRole('link', { name: 'Outcomes page' })).toHaveAttribute(
        'href',
        '/outcomes?range=7d&kind=slot_move',
      );
    });

    it('gives no ratio for a run that did not succeed, as the live card does', async () => {
      getRebalanceRunHistory.mockResolvedValue([run({ state: 'failed', endedAt: 5_000 })]);
      await show([], { showHistory: true });
      fireEvent.click(await toggle());
      const entry = (await screen.findAllByRole('listitem'))[0];
      expect(entry).not.toHaveTextContent('not measured');
      expect(entry).not.toHaveTextContent('Projected');
    });

    it('says so when no run was stored', async () => {
      getRebalanceRunHistory.mockResolvedValue([]);
      await show([], { showHistory: true });

      fireEvent.click(await toggle());

      expect(
        await screen.findByText('No slot rebalance was started in the last 7 days.'),
      ).toBeInTheDocument();
    });

    it('keeps the stored runs and warns when a refresh of the history fails', async () => {
      getRebalanceRunHistory.mockResolvedValue([run({ state: 'succeeded', endedAt: 5_000 })]);
      const client = await show([], { showHistory: true });
      fireEvent.click(await toggle());
      (await screen.findAllByRole('listitem'))[0];

      getRebalanceRunHistory.mockRejectedValue(new Error('Network error'));
      await act(async () => {
        await client.invalidateQueries({ queryKey: ['slot-rebalance-history'] });
      });

      expect(await screen.findByRole('alert', {}, { timeout: 5_000 })).toHaveTextContent(
        'Could not refresh the slot rebalance history. The last list read is shown.',
      );
      expect(screen.getAllByRole('listitem')[0]).toHaveTextContent('Done');
    });

    it('is offered when the live runs cannot be read', async () => {
      getRebalanceRuns.mockRejectedValue(new Error('Network error'));
      getRebalanceRunHistory.mockResolvedValue([]);
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <RebalanceRuns connectionId="conn-1" showHistory />
          </MemoryRouter>
        </QueryClientProvider>,
      );
      fireEvent.click(await toggle());
      expect(
        await screen.findByText('No slot rebalance was started in the last 7 days.'),
      ).toBeInTheDocument();
    });

    it('says so when the history cannot be read', async () => {
      getRebalanceRunHistory.mockRejectedValue(new Error('Network error'));
      await show([], { showHistory: true });

      fireEvent.click(await toggle());

      expect(await screen.findByRole('alert', {}, { timeout: 5_000 })).toHaveTextContent(
        'Could not read the slot rebalance history.',
      );
    });
  });
});
