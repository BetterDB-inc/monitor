import { cloneElement, type ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import {
  DEFAULT_SCALE_RECOMMENDATION_SETTINGS,
  type ScaleEvaluation,
  type ScaleInRead,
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
import { outcomeSentence } from './scale-recommendation-text';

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
  scaleIn: null,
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
    scaleIn: null,
  },
  targetHistory: [],
  snooze: null,
  actedOn: null,
  clearedReason: null,
  clearedBlockers: null,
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

  it('says a primary with no limit whose memory could not be read is unreadable', async () => {
    get.mockResolvedValue(
      proView({
        evaluation: {
          ...evaluation,
          primaries: [
            { ...evaluation.primaries[0], usedMemory: null, maxmemory: 0, memoryShare: null },
          ],
        },
      }),
    );
    history.mockResolvedValue([]);
    renderCard();
    expect(await screen.findByRole('table', { name: 'Primaries' })).toHaveTextContent(
      'could not be read, no limit',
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

  it('names a one-hour window in the singular', () => {
    const pending: ScaleRecommendation = {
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
    };
    expect(outcomeSentence(pending, 60)).toContain('for 1 hour');
    expect(outcomeSentence(pending, 120)).toContain('for 2 hours');
    expect(outcomeSentence(pending, 90)).toContain('for 90 minutes');
  });

  const scaleIn: ScaleInRead = {
    recommended: true,
    blockers: [],
    targetShards: 4,
    floor: 3,
    coverage: 1,
    readyInMs: null,
    shortDays: 0,
    retentionDays: null,
    cpu: {
      avg: 0.3,
      max: 0.35,
      coveredMinutes: 20_160,
      busiestHour: { from: Date.UTC(2026, 11, 9, 14), avg: 0.34, max: 0.4 },
      peakMax: 0.42,
    },
    memory: {
      avg: 0.3,
      max: 0.32,
      coveredMinutes: 20_160,
      busiestHour: { from: Date.UTC(2026, 11, 9, 14), avg: 0.31, max: 0.33 },
      peakMax: 0.33,
    },
    projection: { cpuAvgAfter: 0.425, memoryAvgAfter: 0.3875, cpuMaxAfter: 0.525, memoryMaxAfter: 0.4125 },
    memoryFit: {
      nodeId: 'n1',
      address: '10.0.0.1:6379',
      usedMemory: 1024 ** 3,
      freeOnRest: 4 * 1024 ** 3,
      needed: 1.5 * 1024 ** 3,
      fits: true,
    },
    lastIncreaseAt: null,
    lastDecreaseAt: null,
    reopensAt: null,
  };
  const scaleInRecord: ScaleRecommendation = {
    ...record,
    id: 'rec-in',
    direction: 'in',
    currentShards: 5,
    targetShards: 4,
    uncappedTarget: 4,
    highestTarget: 4,
    highestShards: 5,
    rules: ['cpu', 'memory'],
    evidence: { ...record.evidence, scaleIn },
  };
  const quietEvaluation: ScaleEvaluation = {
    ...evaluation,
    state: 'ok',
    currentShards: 5,
    targetShards: null,
    uncappedTarget: null,
    rules: [],
    notes: [],
    projection: null,
    scaleIn,
  };

  it('shows Pro a recommendation to remove a shard with its 14 days, projection and memory fit', async () => {
    get.mockResolvedValue(proView({ evaluation: quietEvaluation, recommendation: scaleInRecord }));
    history.mockResolvedValue([]);
    renderCard();
    const card = await screen.findByRole('region', { name: 'Scaling recommendation' });
    expect(await within(card).findByText('Remove 1 shard (5 to 4).')).toBeInTheDocument();
    expect(within(card).getByText('Recommended')).toBeInTheDocument();
    expect(
      within(card).getByText(
        'On each of the last 14 days, busiest hour included, CPU and memory stayed at or under 40% on average and 60% on the busiest primary.',
      ),
    ).toBeInTheDocument();
    const days = within(card).getByRole('list', { name: 'Last 14 days' });
    expect(days).toHaveTextContent('CPU: average 30%, busiest primary 35% over 14 days.');
    expect(days).toHaveTextContent('Busiest hour');
    expect(days).toHaveTextContent('average 34%, busiest primary 40%');
    expect(
      within(card).getByText(
        'With one shard fewer, the cluster average at the busiest hour would be about 43% CPU and 39% memory, and the busiest primary about 53% CPU and 41% memory. The average must stay under the 50% target, and neither may reach the scale-out lines.',
      ),
    ).toBeInTheDocument();
    expect(
      within(card).getByText(
        /Memory check, tightest primary 10\.0\.0\.1:6379: it holds 1.00 GB\. The other primaries have 4.00 GB free; 1.5 times its data is 1.50 GB\./,
      ),
    ).toBeInTheDocument();
    expect(within(card).queryByText(/After the change: CPU average/)).not.toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Snooze' })).toBeInTheDocument();
  });

  it('says why one shard fewer is not offered while scale in is on', async () => {
    get.mockResolvedValue(
      proView({
        recommendation: null,
        evaluation: {
          ...quietEvaluation,
          scaleIn: {
            ...scaleIn,
            recommended: false,
            blockers: [
              'memory_storage',
              'eviction_policy',
              'floor',
              'recent_scale_out',
              'cpu_unreadable',
            ],
            floor: 3,
          },
        },
      }),
    );
    history.mockResolvedValue([]);
    renderCard();
    const why = await screen.findByRole('list', { name: 'Why not scale in' });
    expect(why).toHaveTextContent('With STORAGE_TYPE=memory BetterDB keeps 7 days');
    expect(why).toHaveTextContent('A primary has an eviction policy.');
    expect(why).toHaveTextContent('The cluster is at its floor of 3 shards.');
    expect(why).toHaveTextContent('The shard count grew in the last 14 days');
    expect(why).toHaveTextContent('CPU cannot be read on enough primaries');
    expect(screen.getByText('No change needed')).toBeInTheDocument();
  });

  it('says how much history scale in still needs', async () => {
    get.mockResolvedValue(
      proView({
        recommendation: null,
        evaluation: {
          ...quietEvaluation,
          scaleIn: {
            ...scaleIn,
            recommended: false,
            blockers: ['history'],
            coverage: 0.5,
            readyInMs: 4 * 86_400_000,
          },
        },
      }),
    );
    history.mockResolvedValue([]);
    renderCard();
    expect(
      await screen.findByText(
        'Not enough history yet: scale in needs the last 14 complete UTC days, with 80% of the minutes of each covered. About 4 days to go.',
      ),
    ).toBeInTheDocument();
  });

  it('does not show a recommendation that has no open record yet', async () => {
    get.mockResolvedValue(proView({ recommendation: null, evaluation: quietEvaluation }));
    history.mockResolvedValue([]);
    renderCard();
    expect(await screen.findByText('No change needed')).toBeInTheDocument();
    expect(screen.queryByText('Recommended')).not.toBeInTheDocument();
  });

  it('keeps the reasons and the state in view while a scale-in record is open', async () => {
    get.mockResolvedValue(
      proView({
        recommendation: scaleInRecord,
        evaluation: {
          ...quietEvaluation,
          state: 'collecting',
          readyInMs: 10 * 60_000,
          scaleIn: { ...scaleIn, recommended: false, blockers: ['recent_scale_in'], lastDecreaseAt: Date.UTC(2026, 11, 9) },
        },
      }),
    );
    history.mockResolvedValue([]);
    renderCard();
    expect(await screen.findByText('Remove 1 shard (5 to 4).')).toBeInTheDocument();
    expect(screen.getByText('Collecting data. A result is ready in about 10 minutes.')).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Why not scale in' })).toHaveTextContent(
      'The shard count went down in the last 14 days',
    );
  });

  it('says what ends the snooze of a scale-in recommendation', async () => {
    get.mockResolvedValue(proView({ evaluation: quietEvaluation, recommendation: scaleInRecord }));
    history.mockResolvedValue([]);
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Snooze' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('It ends after the chosen number of days.');
    expect(dialog).toHaveTextContent('It ends early if the target shard count falls.');
    expect(dialog).not.toHaveTextContent('target shard count rises');
  });

  it('says a snoozed scale-in recommendation ends early when the target falls', async () => {
    get.mockResolvedValue(
      proView({
        evaluation: quietEvaluation,
        recommendation: {
          ...scaleInRecord,
          snooze: { at: 1, until: Date.UTC(2026, 11, 20), note: null, target: 4, by: null },
        },
      }),
    );
    history.mockResolvedValue([]);
    renderCard();
    expect(await screen.findByText(/It ends early if the target falls below 4/)).toBeInTheDocument();
  });

  it('says when a scale-in recommendation that cleared for safety may open again', async () => {
    const reopensAt = Date.UTC(2026, 11, 10, 12);
    get.mockResolvedValue(
      proView({
        recommendation: null,
        evaluation: {
          ...quietEvaluation,
          scaleIn: { ...scaleIn, recommended: false, blockers: ['recently_cleared'], reopensAt },
        },
      }),
    );
    history.mockResolvedValue([]);
    renderCard();
    expect(
      await screen.findByText(
        `A recommendation to remove a shard cleared because removing it was no longer safe. None opens again before ${new Date(reopensAt).toLocaleString()}.`,
      ),
    ).toBeInTheDocument();
  });

  it('says when the retention window is too short for scale in', async () => {
    get.mockResolvedValue(
      proView({
        recommendation: null,
        evaluation: {
          ...quietEvaluation,
          scaleIn: { ...scaleIn, recommended: false, blockers: ['short_retention'], retentionDays: 7 },
        },
      }),
    );
    history.mockResolvedValue([]);
    renderCard();
    expect(
      await screen.findByText('Scale in needs 14 complete days of history, which takes up to 15 days of samples. This installation keeps 7 days.'),
    ).toBeInTheDocument();
  });

  it('shows Community only that a scale-in recommendation exists', async () => {
    get.mockResolvedValue({
      tier: 'community',
      clusterId: 'seed',
      connectionId: 'seed',
      state: 'ok',
      reason: null,
      readyInMs: null,
      direction: 'in',
    });
    renderCard();
    expect(
      await screen.findByText(
        'This cluster has a scaling recommendation. Details are available on Pro.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByText('Recommended')).toBeInTheDocument();
    expect(screen.queryByText(/Remove 1 shard/)).not.toBeInTheDocument();
  });

  it('turns scale in on from the settings', async () => {
    get.mockResolvedValue(proView());
    history.mockResolvedValue([]);
    saveSettings.mockResolvedValue({ ...DEFAULT_SCALE_RECOMMENDATION_SETTINGS, scaleIn: true });
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Settings' }));
    const dialog = await screen.findByRole('dialog');
    const toggle = within(dialog).getByRole('switch', { name: 'Scale in' });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(saveSettings).toHaveBeenCalledWith('seed', {
        ...DEFAULT_SCALE_RECOMMENDATION_SETTINGS,
        scaleIn: true,
      }),
    );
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
