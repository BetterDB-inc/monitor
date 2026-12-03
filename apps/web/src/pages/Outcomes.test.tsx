import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  OutcomePage,
  OutcomeRecord,
  OutcomeSourceStatus,
  OutcomeSummary,
} from '@betterdb/shared';
import { renderWithQuery } from '../test/test-utils';

vi.mock('../hooks/useConnection', () => ({
  useConnection: () => ({ currentConnection: { id: 'conn-1' } }),
}));

const listOutcomes = vi.fn();
const getOutcomeSummary = vi.fn();

vi.mock('../api/outcomes', () => ({
  listOutcomes: (...args: unknown[]) => listOutcomes(...args),
  getOutcomeSummary: (...args: unknown[]) => getOutcomeSummary(...args),
}));

import { Outcomes } from './Outcomes';

const DAY = 24 * 60 * 60_000;

const status = (overrides: Partial<OutcomeSourceStatus> = {}): OutcomeSourceStatus[] =>
  (['placement', 'cache_proposal', 'bulk_delete'] as const).map((source) => ({
    source,
    available: true,
    truncated: false,
    error: null,
    ...(source === overrides.source ? overrides : {}),
  }));

function record(overrides: Partial<OutcomeRecord> = {}): OutcomeRecord {
  return {
    id: 'placement:a1',
    source: 'placement',
    sourceId: 'a1',
    connectionId: 'conn-1',
    kind: 'slot_move',
    title: 'Moved 17 slots off shard abcdef01 to 2 shards',
    detail: 'Node CPU dropped as projected.',
    trigger: 'approved',
    actor: { userId: 'u1', email: 'ops@example.com', via: 'session' },
    startedAt: Date.now() - 60_000,
    endedAt: null,
    verifiedAt: null,
    verdict: 'improved',
    metric: {
      label: 'Hot shard node CPU, times the median',
      unit: 'x median',
      before: 2.4,
      projected: 1.3,
      measured: 1.2,
      lowerIsBetter: true,
    },
    revertedBySourceId: null,
    link: '/cluster',
    ...overrides,
  };
}

const page = (overrides: Partial<OutcomePage> = {}): OutcomePage => ({
  items: [],
  nextCursor: null,
  sources: status(),
  from: 0,
  to: 1,
  ...overrides,
});

const summary = (overrides: Partial<OutcomeSummary> = {}): OutcomeSummary => ({
  from: 0,
  to: 1,
  scope: 'connection',
  connections: 1,
  total: 12,
  byVerdict: {
    improved: 6,
    no_change: 2,
    worse: 1,
    reverted: 1,
    inconclusive: 0,
    failed: 0,
    pending: 0,
    not_measured: 2,
  },
  byKind: [],
  judged: 10,
  improvedShare: 0.6,
  sources: status(),
  ...overrides,
});

let location = '';

function LocationProbe() {
  const current = useLocation();
  location = `${current.pathname}${current.search}`;
  return null;
}

function renderPage(path = '/outcomes') {
  return renderWithQuery(
    <MemoryRouter initialEntries={[path]}>
      <LocationProbe />
      <Outcomes />
    </MemoryRouter>,
  );
}

describe('Outcomes page', () => {
  beforeEach(() => {
    listOutcomes.mockReset();
    getOutcomeSummary.mockReset();
    listOutcomes.mockResolvedValue(page());
    getOutcomeSummary.mockResolvedValue(summary());
  });

  it('shows the summary tiles', async () => {
    renderPage();
    const tiles = await screen.findByTestId('outcome-tiles');
    expect(within(tiles).getByText('Changes made').previousSibling?.textContent).toBe('12');
    expect(within(tiles).getByText('Improved').previousSibling?.textContent).toBe('6');
    expect(within(tiles).getByText('60% of judged changes')).toBeTruthy();
    expect(within(tiles).getByText('No change').previousSibling?.textContent).toBe('2');
    expect(within(tiles).getByText('Worse or reverted').previousSibling?.textContent).toBe('2');
    expect(within(tiles).getByText('Not measured').previousSibling?.textContent).toBe('2');
  });

  it('leaves out the share when nothing was judged', async () => {
    getOutcomeSummary.mockResolvedValue(summary({ improvedShare: null }));
    renderPage();
    await screen.findByTestId('outcome-tiles');
    expect(screen.queryByText(/of judged changes/)).toBeNull();
  });

  it('shows a row per record with its result, verdict and actor', async () => {
    listOutcomes.mockResolvedValue(
      page({
        items: [
          record(),
          record({
            id: 'bulk_delete:b1',
            source: 'bulk_delete',
            kind: 'bulk_delete',
            title: 'Deleted keys matching session:*',
            detail: null,
            trigger: 'automatic',
            actor: null,
            verdict: 'not_measured',
            metric: {
              label: 'Keys deleted',
              unit: 'keys',
              before: 12000,
              projected: null,
              measured: 11500,
              lowerIsBetter: false,
            },
            link: '/bulk-delete',
          }),
          record({
            id: 'cache_proposal:c1',
            title: 'Invalidated entries of cache faq',
            detail: 'Waiting for the outcome evaluation.',
            metric: null,
            actor: null,
            verdict: 'pending',
          }),
        ],
      }),
    );
    renderPage();

    const link = await screen.findByRole('link', {
      name: 'Moved 17 slots off shard abcdef01 to 2 shards',
    });
    expect(link.getAttribute('href')).toBe('/cluster');
    expect(screen.getByText('Node CPU dropped as projected.')).toBeTruthy();
    expect(screen.getByText('2.40x → 1.20x')).toBeTruthy();
    expect(screen.getByText('projected 1.30x')).toBeTruthy();
    expect(screen.getByText('ops@example.com')).toBeTruthy();
    expect(screen.getByText('Improved', { selector: 'div.rounded-full' })).toBeTruthy();
    expect(screen.getByText('11,500 of 12,000 keys deleted')).toBeTruthy();
    expect(screen.getByText('System')).toBeTruthy();
    expect(screen.getByText('In progress', { selector: 'div.rounded-full' })).toBeTruthy();
    expect(screen.getAllByText('—').length).toBeGreaterThan(0);
  });

  it('shows a notice for each unavailable, failed and truncated source', async () => {
    listOutcomes.mockResolvedValue(
      page({
        sources: [
          { source: 'placement', available: false, truncated: false, error: null },
          { source: 'cache_proposal', available: true, truncated: false, error: 'database is locked' },
          { source: 'bulk_delete', available: true, truncated: true, error: null },
        ],
      }),
    );
    renderPage();
    expect(await screen.findByText('Slot move outcomes need a Pro licence.')).toBeTruthy();
    expect(
      screen.getByText('Cache proposal outcomes could not be read: database is locked.'),
    ).toBeTruthy();
    expect(
      screen.getByText('Showing the most recent 2,000 bulk delete changes in this period.'),
    ).toBeTruthy();
  });

  it('shows a notice for a source truncated behind the summary', async () => {
    getOutcomeSummary.mockResolvedValue(
      summary({ scope: 'all', sources: status({ source: 'cache_proposal', truncated: true }) }),
    );
    renderPage('/outcomes?scope=all');
    expect(
      await screen.findByText('Showing the most recent 2,000 cache proposal changes in this period.'),
    ).toBeTruthy();
  });

  it('asks for a fresh period on every read', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000 * DAY);
    renderPage();
    await waitFor(() => expect(listOutcomes).toHaveBeenCalled());
    expect(listOutcomes.mock.calls[0][1]).toMatchObject({ from: 970 * DAY });
    expect(listOutcomes.mock.calls[0][1].to).toBeUndefined();
    now.mockReturnValue(1_001 * DAY);
    fireEvent.change(screen.getByLabelText('Period'), { target: { value: '7d' } });
    await waitFor(() => expect(listOutcomes.mock.calls.at(-1)![1].from).toBe(994 * DAY));
    now.mockRestore();
  });

  it('says there were no changes in the period', async () => {
    renderPage();
    expect(await screen.findByText('No changes in this period.')).toBeTruthy();
  });

  it('explains the licence when every source is unavailable', async () => {
    listOutcomes.mockResolvedValue(
      page({
        sources: status().map((each) => ({ ...each, available: false })),
      }),
    );
    renderPage();
    expect(
      await screen.findByText(
        'Outcomes are recorded for slot moves, cache proposals and bulk deletes, which need a Pro licence.',
      ),
    ).toBeTruthy();
  });

  it('reads the last 30 days by default', async () => {
    renderPage();
    await waitFor(() => expect(listOutcomes).toHaveBeenCalled());
    const [connectionId, params] = listOutcomes.mock.calls[0];
    expect(connectionId).toBe('conn-1');
    expect(Date.now() - params.from).toBeLessThan(30 * DAY + 60_000);
    expect(Date.now() - params.from).toBeGreaterThanOrEqual(30 * DAY);
    expect(params.to).toBeUndefined();
    expect(params.kinds).toBeUndefined();
    const [, summaryParams] = getOutcomeSummary.mock.calls[0];
    expect(summaryParams).toMatchObject({ scope: 'connection' });
  });

  it('applies filters from the URL', async () => {
    renderPage('/outcomes?range=7d&scope=all&kind=slot_move,bulk_delete&verdict=worse');
    await waitFor(() => expect(listOutcomes).toHaveBeenCalled());
    const [, params] = listOutcomes.mock.calls[0];
    expect(Date.now() - params.from).toBeLessThan(7 * DAY + 60_000);
    expect(Date.now() - params.from).toBeGreaterThanOrEqual(7 * DAY);
    expect(params.kinds).toEqual(['slot_move', 'bulk_delete']);
    expect(params.verdicts).toEqual(['worse']);
    expect(getOutcomeSummary.mock.calls[0][1]).toMatchObject({ scope: 'all' });
  });

  it('puts the filters in the request and the URL', async () => {
    renderPage('/outcomes?connection=conn-1');
    await waitFor(() => expect(listOutcomes).toHaveBeenCalled());

    fireEvent.change(screen.getByLabelText('Period'), { target: { value: '24h' } });
    fireEvent.click(within(screen.getByRole('group', { name: 'Kind' })).getByText('Slot move'));
    fireEvent.click(within(screen.getByRole('group', { name: 'Verdict' })).getByText('Worse'));
    fireEvent.click(screen.getByText('All connections'));

    await waitFor(() => {
      const [, params] = listOutcomes.mock.calls.at(-1)!;
      expect(Date.now() - params.from).toBeLessThan(DAY + 60_000);
      expect(Date.now() - params.from).toBeGreaterThanOrEqual(DAY);
      expect(params.kinds).toEqual(['slot_move']);
      expect(params.verdicts).toEqual(['worse']);
    });
    expect(getOutcomeSummary.mock.calls.at(-1)![1]).toMatchObject({ scope: 'all' });
    const search = new URLSearchParams(location.split('?')[1]);
    expect(Object.fromEntries(search)).toEqual({
      connection: 'conn-1',
      range: '24h',
      kind: 'slot_move',
      verdict: 'worse',
      scope: 'all',
    });

    fireEvent.click(within(screen.getByRole('group', { name: 'Kind' })).getByText('Slot move'));
    await waitFor(() => expect(location).not.toContain('kind='));
  });

  it('loads more with the cursor', async () => {
    listOutcomes
      .mockResolvedValueOnce(page({ items: [record()], nextCursor: 'next-1' }))
      .mockResolvedValueOnce(
        page({ items: [record({ id: 'placement:a2', title: 'Second move' })], nextCursor: null }),
      );
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));

    expect(await screen.findByText('Second move')).toBeTruthy();
    expect(listOutcomes.mock.calls[1][1]).toMatchObject({ cursor: 'next-1', from: 0, to: 1 });
    expect(listOutcomes.mock.calls[0][1].cursor).toBeUndefined();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull());
  });
});
