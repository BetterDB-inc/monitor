import { cloneElement, type ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import {
  DEFAULT_SCALE_RECOMMENDATION_SETTINGS,
  type ScaleEvaluation,
  type ScaleRecommendation,
  type ScaleRecommendationView,
} from '@betterdb/shared';
import { renderWithQuery } from '../../test/test-utils';

const { get, history, snooze, unsnooze, saveSettings, canMutate } = vi.hoisted(() => ({
  get: vi.fn(),
  history: vi.fn(),
  snooze: vi.fn(),
  unsnooze: vi.fn(),
  saveSettings: vi.fn(),
  canMutate: vi.fn(() => true),
}));

vi.mock('../../api/scale-recommendation', () => ({
  scaleRecommendationApi: { get, history, snooze, unsnooze, saveSettings },
}));
vi.mock('../../hooks/useCanMutate', () => ({ useCanMutate: canMutate }));
vi.mock('recharts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('recharts')>();
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: ReactElement }) =>
      cloneElement(children as ReactElement<{ width: number; height: number }>, { width: 600, height: 220 }),
  };
});

import { ScaleRecommendationCard } from './ScaleRecommendationCard';

const cpu = {
  ran: true,
  notRunReason: null,
  fired: true,
  viaMaxOnly: false,
  avg: 0.75,
  max: 0.8,
  overShare: 1,
  coveredMinutes: 120,
};
const memory = {
  applies: false,
  leftOutReason: 'eviction_policy' as const,
  fired: false,
  avg: null,
  max: null,
  overShare: null,
  coveredMinutes: 0,
  forecast: null,
};

const evaluation: ScaleEvaluation = {
  clusterId: 'seed',
  evaluatedAt: 1,
  state: 'recommended',
  reason: null,
  readyInMs: null,
  coverage: 1,
  currentShards: 3,
  targetShards: 5,
  uncappedTarget: 5,
  rules: ['cpu'],
  cpu,
  memory,
  keyLevel: null,
  rebalanceShardId: null,
  notes: ['hot_key_unchecked'],
  projection: { cpuAvgAfter: 0.45, memoryAvgAfter: null, commandCpuPerShardAfter: null },
  primaries: [
    {
      nodeId: 'n1',
      shardId: 'n1',
      address: '10.0.0.1:6379',
      cpuBusy: 0.75,
      cpuSource: 'main_thread',
      memoryShare: 0.3,
      usedMemory: 300,
      maxmemory: 1000,
      maxmemoryPolicy: 'allkeys-lru',
      ioThreadsActive: false,
    },
  ],
  context: { evictedPerSec: 2, opsPerSec: 1000, connectedClients: 40, eventLoopBusy: 0.5 },
  slotStats: 'unsupported',
  latestMinuteOver: true,
  latestMinuteMeasured: true,
  latestCompleteAt: 1_000,
  topology: 'n1:16384',
};

const record: ScaleRecommendation = {
  id: 'rec-1',
  clusterId: 'seed',
  direction: 'out',
  status: 'open',
  openedAt: 1,
  updatedAt: 1,
  lastRecommendedAt: 1,
  quietMs: 0,
  quietCountedAt: null,
  revision: 0,
  highestTarget: 5,
  highestShards: 3,
  closedAt: null,
  currentShards: 3,
  targetShards: 5,
  uncappedTarget: 5,
  rules: ['cpu'],
  evidence: {
    cpu,
    memory,
    notes: ['hot_key_unchecked'],
    projection: evaluation.projection,
    primaries: evaluation.primaries,
    context: evaluation.context,
    slotStats: 'unsupported',
  },
  targetHistory: [],
  snooze: null,
  actedOn: null,
};

const proView = (over: Partial<ScaleRecommendationView> = {}): ScaleRecommendationView => ({
  tier: 'pro',
  clusterId: 'seed',
  connectionId: 'seed',
  evaluation,
  recommendation: record,
  pendingOutcome: null,
  series: [{ timestamp: 1, cpuAvg: 0.75, cpuMax: 0.8, memoryAvg: null, memoryMax: null }],
  settings: DEFAULT_SCALE_RECOMMENDATION_SETTINGS,
  ...over,
});

const renderCard = () =>
  renderWithQuery(
    <MemoryRouter>
      <ScaleRecommendationCard connectionId="seed" />
    </MemoryRouter>,
  );

afterEach(() => {
  vi.clearAllMocks();
  canMutate.mockReturnValue(true);
});

describe('ScaleRecommendationCard', () => {
  it('shows Community that a recommendation exists, and no detail', async () => {
    get.mockResolvedValue({
      tier: 'community',
      clusterId: 'seed',
      connectionId: 'seed',
      state: 'recommended',
      reason: null,
      readyInMs: null,
      direction: 'out',
    });
    renderCard();
    expect(
      await screen.findByText('This cluster has a scaling recommendation. Details are available on Pro.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Add 2 shards/)).not.toBeInTheDocument();
    expect(history).not.toHaveBeenCalled();
  });

  it('shows Pro the target, why, the projection, the notes and the primaries', async () => {
    get.mockResolvedValue(proView());
    history.mockResolvedValue([]);
    renderCard();
    const card = await screen.findByRole('region', { name: 'Scaling recommendation' });
    expect(await within(card).findByText('Add 2 shards (3 to 5).')).toBeInTheDocument();
    expect(
      within(card).getByText('CPU: average 75%, busiest primary 80% over the last 2 hours.'),
    ).toBeInTheDocument();
    expect(within(card).getByText(/After the change: CPU average about 45%/)).toBeInTheDocument();
    expect(
      within(card).getByText(
        'BetterDB could not check whether a single key or hash tag causes this load.',
      ),
    ).toBeInTheDocument();
    expect(within(card).getByRole('table', { name: 'Primaries' })).toHaveTextContent(
      'Main thread CPU time',
    );
    expect(within(card).getByRole('link', { name: 'Cache Size Simulator' })).toHaveAttribute(
      'href',
      '/cache-simulator',
    );
  });

  it('names the hot slots found next to a recommendation that stands', async () => {
    get.mockResolvedValue(
      proView({
        recommendation: {
          ...record,
          evidence: {
            ...record.evidence,
            notes: ['hot_key_present'],
            hotKeys: { nodeIds: ['n1'], slots: [42] },
          },
        },
      }),
    );
    history.mockResolvedValue([]);
    renderCard();
    expect(
      await screen.findByText(
        'A hot key or hash tag was also found. The other primaries are over the line without it, so the recommendation stands. Hot slot: 42.',
      ),
    ).toBeInTheDocument();
  });

  it('snoozes for 30 days with a note', async () => {
    get.mockResolvedValue(proView());
    history.mockResolvedValue([]);
    snooze.mockResolvedValue({ ...record, snooze: { at: 1, until: 2, note: 'later', target: 5, by: null } });
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Snooze' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '30 days' }));
    fireEvent.change(within(dialog).getByLabelText('Note'), { target: { value: 'later' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Snooze' }));
    await waitFor(() => expect(snooze).toHaveBeenCalledWith('seed', 30, 'later'));
  });

  it('hides snooze from members and shows the settings read-only', async () => {
    canMutate.mockReturnValue(false);
    get.mockResolvedValue(proView());
    history.mockResolvedValue([]);
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'View settings' }));
    expect(screen.queryByRole('button', { name: 'Snooze' })).not.toBeInTheDocument();
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText('Window (minutes)')).toBeDisabled();
    expect(within(dialog).queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });

  it('shows why the CPU rule does not run with I/O threads on', async () => {
    get.mockResolvedValue(
      proView({
        recommendation: null,
        evaluation: {
          ...evaluation,
          state: 'ok',
          targetShards: null,
          rules: [],
          notes: ['cpu_left_out'],
          cpu: { ...cpu, ran: false, notRunReason: 'io_threads', fired: false },
        },
      }),
    );
    history.mockResolvedValue([]);
    renderCard();
    expect(await screen.findByText(/I\/O threads are on and the server is older than Valkey 9.1/)).toBeInTheDocument();
  });

  it('says what the acted-on change is waiting for', async () => {
    get.mockResolvedValue(
      proView({
        recommendation: null,
        evaluation: { ...evaluation, state: 'ok' },
        pendingOutcome: {
          ...record,
          status: 'acted_on',
          actedOn: {
            at: 1,
            shardsBefore: 3,
            shardsAfter: 5,
            before: { cpuAvg: 0.75, memoryAvg: null },
            topology: 't',
            stableSince: 1,
            after: null,
            verdict: 'pending',
            verdictAt: null,
            detail: null,
          },
        },
      }),
    );
    history.mockResolvedValue([]);
    renderCard();
    expect(await screen.findByText(/The shard count went from 3 to 5\./)).toBeInTheDocument();
  });

  it('shows the field errors a save returns', async () => {
    const { ApiError } = await import('../../api/client');
    get.mockResolvedValue(proView());
    history.mockResolvedValue([]);
    saveSettings.mockRejectedValue(
      new ApiError('Bad request', 400, { errors: ['windowMinutes: Too small'] }),
    );
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Settings' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Window (minutes)'), { target: { value: '5' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('windowMinutes: Too small');
    expect(saveSettings).toHaveBeenCalledWith('seed', { ...DEFAULT_SCALE_RECOMMENDATION_SETTINGS, windowMinutes: 5 });
  });
});
