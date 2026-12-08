import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  DEFAULT_PLACEMENT_SETTINGS,
  PLACEMENT_OPEN_STATES,
  type PlacementAction,
  type PlacementActionListParams,
  type PlacementActionView,
  type PlacementMode,
  type PlacementSettings,
  type PlacementVerdict,
  type PlacementStatus,
} from '@betterdb/shared';
import type { RebalancePlan } from '../../types/anomaly';
import type { DiscoveredNode } from '../../types/cluster';

const { api, canMutate } = vi.hoisted(() => ({
  api: {
    listActions: vi.fn(),
    approveAction: vi.fn(),
    rejectAction: vi.fn(),
    cancelAction: vi.fn(),
    rollbackAction: vi.fn(),
    previewRollback: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    clusterNodes: vi.fn(),
  },
  canMutate: vi.fn(() => true),
}));

vi.mock('../../api/placement', () => ({ placementApi: api }));
vi.mock('../../hooks/useCanMutate', () => ({ useCanMutate: canMutate }));

import { ApiError } from '../../api/client';
import { PlacementActions } from './PlacementActions';

const CREATED = new Date(2026, 10, 26, 14, 0).getTime();
const EXPIRES = new Date(2026, 10, 26, 14, 30).toLocaleTimeString([], {
  hour: '2-digit',
  minute: '2-digit',
});
const PAUSED = new Date(2026, 10, 26, 13, 5);
const PAUSED_TIME = PAUSED.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

const SOURCE = 'aaaaaaaa11';
const TARGET = 'bbbbbbbb22';

const plan: RebalancePlan = {
  kind: 'plan',
  action: 'spread',
  effect: 'resolves',
  sourceShardId: SOURCE,
  moves: [
    {
      targetShardId: TARGET,
      targetAddr: '10.0.0.2:6379',
      ranges: [
        [0, 99],
        [200, 200],
      ],
      slotCount: 101,
      keyCount: 1200,
      cpuUsecPerSecond: 200_000,
      shareOfShard: 0.3,
    },
  ],
  pinnedSlots: [],
  projection: [
    {
      shardId: SOURCE,
      nodeAddr: '10.0.0.1:6379',
      role: 'source',
      before: { cpuUsecPerSecond: 900_000, share: 0.6, ratio: 3 },
      after: { cpuUsecPerSecond: 700_000, share: 0.45, ratio: 1.2 },
    },
    {
      shardId: TARGET,
      nodeAddr: '10.0.0.2:6379',
      role: 'target',
      before: { cpuUsecPerSecond: 300_000, share: 0.2, ratio: 1 },
      after: { cpuUsecPerSecond: 500_000, share: 0.33, ratio: 1.1 },
    },
  ],
  medianBefore: 300_000,
  medianAfter: 300_000,
  warnings: [{ code: 'fewer_replicas', shardId: TARGET }],
  plannedAfter: [],
};

function action(overrides: Partial<PlacementActionView> = {}): PlacementActionView {
  return {
    id: 'act-1',
    connectionId: 'conn-1',
    clusterNodes: [SOURCE, TARGET],
    kind: 'spread',
    state: 'proposed',
    modeAtCreation: 'approve',
    plan,
    settingsSnapshot: {
      ...DEFAULT_PLACEMENT_SETTINGS,
      maxMigrationsPerHour: 3,
      maxBytesPerHour: 1024 ** 3,
      abortLatencyMs: 60,
      resolveRatio: 1.3,
      maintenanceWindows: [{ days: [1, 2], start: '02:00', durationMinutes: 120 }],
    },
    policyVersion: 2,
    gateDecisions: [],
    approvedBy: null,
    proposedBy: null,
    loadBefore: null,
    loadProjected: { projectedRatio: 1.2 },
    loadMeasured: null,
    verdict: null,
    sourceShardId: SOURCE,
    rollbackOf: null,
    rolledBackBy: null,
    createdAt: CREATED,
    approvedAt: null,
    startedAt: null,
    endedAt: null,
    verifiedAt: null,
    anomalyEventIds: [],
    message: null,
    ...overrides,
  };
}

const running = action({
  id: 'act-2',
  state: 'running',
  approvedAt: CREATED,
  startedAt: CREATED,
  approvedBy: { source: 'ui', userId: 'u1', email: null, via: 'session', tokenId: null },
});

const nodes: DiscoveredNode[] = [
  {
    id: SOURCE,
    address: '10.0.0.1:6379',
    role: 'master',
    slots: [],
    state: 'connected' as DiscoveredNode['state'],
    healthy: true,
    collected: true,
  },
  {
    id: 'replica-1',
    address: '10.0.0.11:6379',
    role: 'replica',
    masterId: SOURCE,
    slots: [],
    state: 'connected' as DiscoveredNode['state'],
    healthy: true,
    collected: false,
  },
  {
    id: TARGET,
    address: '10.0.0.2:6379',
    role: 'master',
    slots: [],
    state: 'connected' as DiscoveredNode['state'],
    healthy: true,
    collected: true,
  },
  {
    id: 'cccccccc33',
    address: '10.0.0.3:6379',
    role: 'master',
    slots: [],
    state: 'connected' as DiscoveredNode['state'],
    healthy: true,
    collected: false,
  },
];

async function show(
  items: PlacementActionView[],
  pausedAt: number | null = null,
  discovered: DiscoveredNode[] = nodes,
  finished: PlacementAction[] = [],
  settings: PlacementSettings = action().settingsSnapshot,
  mode: PlacementMode = 'approve',
  storedMode?: PlacementMode,
) {
  api.listActions.mockImplementation(async (_id: string, params: PlacementActionListParams) => ({
    items: params.states?.includes('proposed') ? items : finished,
    nextCursor: null,
  }));
  api.clusterNodes.mockResolvedValue(discovered);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <PlacementActions
        connectionId="conn-1"
        pausedAt={pausedAt}
        settings={settings}
        mode={mode}
        storedMode={storedMode}
      />
    </QueryClientProvider>,
  );
  await act(async () => {
    await client.invalidateQueries();
  });
  return client;
}

const BLOCKED = {
  allowed: false,
  blockers: [
    { kind: 'paused' as const, scope: 'cluster' as const, detail: 'Slot moves are paused.' },
  ],
  warnings: [],
};

const proposals = () => screen.findByRole('list', { name: 'Proposed slot moves' });

async function openDialog(button: 'Approve' | 'Reject') {
  const list = await proposals();
  fireEvent.click(within(list).getByRole('button', { name: button }));
  return screen.getByRole('dialog');
}

describe('PlacementActions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    canMutate.mockReturnValue(true);
    api.previewRollback.mockResolvedValue({ plan });
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 26, 14, 5) });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads the open actions of the cluster', async () => {
    await show([]);

    expect(api.listActions).toHaveBeenCalledWith(
      'conn-1',
      { states: [...PLACEMENT_OPEN_STATES] },
      expect.anything(),
    );
  });

  it('lists each proposal with Approve and Reject and when it expires', async () => {
    await show([action()]);

    const item = within(await proposals()).getByRole('listitem');
    expect(item).toHaveTextContent('Move slots from 10.0.0.1:6379 to 10.0.0.2:6379.');
    expect(item).toHaveTextContent('From 3x to 1.2x the median.');
    expect(item).toHaveTextContent(`Expires at ${EXPIRES}.`);
    expect(within(item).getByRole('button', { name: 'Approve' })).toBeEnabled();
    expect(within(item).getByRole('button', { name: 'Reject' })).toBeEnabled();
  });

  it('says when no slot move is proposed', async () => {
    await show([]);

    expect(await screen.findByText('No slot move is proposed.')).toBeInTheDocument();
  });

  it('shows the policy an approval runs with, not the one the proposal was made under', async () => {
    await show([action()], null, nodes, [], {
      ...action().settingsSnapshot,
      maxMigrationsPerHour: 5,
      maintenanceWindows: [],
    });

    const dialog = await openDialog('Approve');
    const rules = within(dialog).getByRole('list', { name: 'Policy rules' });
    expect(rules).toHaveTextContent('At most 5 moves an hour.');
    expect(rules).toHaveTextContent('No maintenance windows.');
  });

  it('repeats the warnings of the safety checks an approval would meet', async () => {
    await show([
      action({
        gate: {
          allowed: true,
          blockers: [],
          warnings: [
            {
              kind: 'outside_window',
              scope: 'cluster',
              detail: 'Outside every maintenance window.',
            },
          ],
        },
      }),
    ]);

    const dialog = await openDialog('Approve');
    expect(within(dialog).getByRole('list', { name: 'Warnings' })).toHaveTextContent(
      'Outside every maintenance window.',
    );
  });

  it('holds Approve and says what the safety checks wait for while they block', async () => {
    await show([action({ gate: BLOCKED })]);

    const item = within(await proposals()).getByRole('listitem');
    expect(item).toHaveTextContent('Waits for: Slot moves are paused.');
    expect(within(item).getByRole('button', { name: 'Approve' })).toBeDisabled();
    expect(within(item).getByRole('button', { name: 'Reject' })).toBeEnabled();
  });

  it('holds the approval in an open dialog once the safety checks block', async () => {
    const client = await show([action()]);
    await openDialog('Approve');

    api.listActions.mockResolvedValue({ items: [action({ gate: BLOCKED })], nextCursor: null });
    await act(async () => {
      await client.invalidateQueries();
    });

    const dialog = screen.getByRole('dialog');
    await waitFor(() => expect(dialog).toHaveTextContent('Waits for: Slot moves are paused.'));
    expect(within(dialog).getByRole('button', { name: 'Approve' })).toBeDisabled();
  });

  it('says when an approval leaves the proposal open', async () => {
    await show([action()]);

    const dialog = await openDialog('Approve');

    expect(dialog).toHaveTextContent(
      'BetterDB starts these moves now if the safety checks still allow them. Otherwise the proposal stays open, unless its plan changed or another slot move took one of its nodes first. Slots that move stay on their target.',
    );
  });

  it('shows no safety check warnings before the checks have run', async () => {
    await show([action({ plan: { ...plan, warnings: [] } })]);

    const dialog = await openDialog('Approve');
    expect(within(dialog).queryByRole('list', { name: 'Warnings' })).not.toBeInTheDocument();
  });

  it('reads the nodes of the card connection only once a dialog opens', async () => {
    await show([action()]);
    expect(api.clusterNodes).not.toHaveBeenCalled();

    await openDialog('Approve');

    await waitFor(() =>
      expect(api.clusterNodes).toHaveBeenCalledWith('conn-1', expect.any(AbortSignal)),
    );
  });

  it('says it is reading the nodes until they arrive', async () => {
    await show([action()]);
    api.clusterNodes.mockReturnValue(new Promise(() => {}));

    const dialog = await openDialog('Approve');

    expect(within(dialog).getByText('Reading the nodes of these shards…')).toBeVisible();
    expect(
      within(dialog).queryByText(
        'Could not tell which nodes of these shards the monitor connects to.',
      ),
    ).toBeNull();
  });

  it('gives the 900 ms PING timeout as the latency limit when abortLatencyMs is above it', async () => {
    await show([action()], null, nodes, [], { ...action().settingsSnapshot, abortLatencyMs: 5000 });

    const dialog = await openDialog('Approve');
    const rules = within(dialog).getByRole('list', { name: 'Policy rules' });
    expect(rules).toHaveTextContent(
      'Waits or stops while a source or target node answers PING slower than 900 ms: abortLatencyMs is 5000 ms, but a PING times out after 900 ms.',
    );
  });

  it('gives the 50 ms floor as the latency limit when abortLatencyMs is below it', async () => {
    await show([action()], null, nodes, [], { ...action().settingsSnapshot, abortLatencyMs: 20 });

    const dialog = await openDialog('Approve');
    const rules = within(dialog).getByRole('list', { name: 'Policy rules' });
    expect(rules).toHaveTextContent(
      'Waits or stops while a source or target node answers PING slower than 50 ms: abortLatencyMs is 20 ms, but the limit is never under 50 ms.',
    );
  });

  it('repeats the moves, warnings, unwatched nodes and policy rules before approving', async () => {
    api.approveAction.mockResolvedValue({});
    await show([action()]);

    const dialog = await openDialog('Approve');
    expect(within(dialog).getByRole('heading', { name: 'Approve this slot move?' })).toBeVisible();
    const moves = within(dialog).getByRole('list', { name: 'Moves' });
    expect(moves).toHaveTextContent('Move slots 0-99 and 200 (101 slots');
    expect(moves).toHaveTextContent('to shard bbbbbbbb at 10.0.0.2:6379');
    expect(within(dialog).getByRole('list', { name: 'Warnings' })).toHaveTextContent(
      'Shard bbbbbbbb has fewer replicas than the hot shard.',
    );
    const unwatched = await within(dialog).findByRole('list', { name: 'Unwatched nodes' });
    expect(unwatched).toHaveTextContent('10.0.0.11:6379');
    expect(unwatched).not.toHaveTextContent('10.0.0.3:6379');
    const rules = within(dialog).getByRole('list', { name: 'Policy rules' });
    expect(rules).toHaveTextContent('Aims to bring the hot shard under 1.3x the median.');
    expect(rules).toHaveTextContent('At most 3 moves an hour.');
    expect(rules).toHaveTextContent('At most 1.00 GB moved an hour.');
    expect(rules).toHaveTextContent('slower than 60 ms');
    expect(rules).toHaveTextContent('Mon, Tue from 02:00 UTC for 120 minutes');
    expect(dialog).toHaveTextContent(`Expires at ${EXPIRES}.`);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Approve' }));

    await waitFor(() =>
      expect(api.approveAction).toHaveBeenCalledWith('conn-1', 'act-1', [
        {
          targetShardId: TARGET,
          ranges: [
            [0, 99],
            [200, 200],
          ],
        },
      ]),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('says when the monitor connects to every node of the move', async () => {
    await show(
      [action()],
      null,
      nodes.map((node) => ({ ...node, collected: true })),
    );

    const dialog = await openDialog('Approve');
    await waitFor(() =>
      expect(dialog).toHaveTextContent('The monitor connects to every node of these shards.'),
    );
  });

  it('cannot tell which nodes it watches when a target shard is missing from discovery', async () => {
    await show(
      [action()],
      null,
      nodes.filter((node) => node.id !== TARGET).map((node) => ({ ...node, collected: true })),
    );

    const dialog = await openDialog('Approve');
    await waitFor(() =>
      expect(dialog).toHaveTextContent(
        'Could not tell which nodes of these shards the monitor connects to.',
      ),
    );
    expect(dialog).not.toHaveTextContent('The monitor connects to every node of these shards.');
  });

  it('scrolls the details within the screen height and keeps the buttons outside them', async () => {
    await show([action()]);

    const dialog = await openDialog('Approve');
    expect(dialog).toHaveClass('max-h-[90dvh]');
    const details = within(dialog).getByRole('region', { name: 'Slot move details' });
    expect(details).toHaveClass('min-h-0', 'overflow-y-auto');
    expect(within(details).queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Approve' })).toBeVisible();
  });

  it('repeats the same details before rejecting and sends the reject', async () => {
    api.rejectAction.mockResolvedValue(action({ state: 'rejected' }));
    await show([action()]);

    const dialog = await openDialog('Reject');
    expect(within(dialog).getByRole('heading', { name: 'Reject this slot move?' })).toBeVisible();
    expect(
      within(dialog).getByText(
        'Nothing moves. For 30 minutes, no plan is proposed that sends any of these slots to the same target.',
      ),
    ).toBeVisible();
    expect(within(dialog).getByRole('list', { name: 'Moves' })).toBeVisible();
    expect(within(dialog).getByRole('list', { name: 'Warnings' })).toBeVisible();
    expect(await within(dialog).findByRole('list', { name: 'Unwatched nodes' })).toBeVisible();
    expect(within(dialog).getByRole('list', { name: 'Policy rules' })).toBeVisible();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Reject' }));

    await waitFor(() => expect(api.rejectAction).toHaveBeenCalledWith('conn-1', 'act-1'));
    expect(api.approveAction).not.toHaveBeenCalled();
  });

  it('shows what the safety checks wait for when an approval is held back', async () => {
    api.approveAction.mockRejectedValue(
      new ApiError('Forbidden', 403, {
        blockedBy: 'gate',
        blockers: [
          { kind: 'latency', scope: 'target', detail: '10.0.0.2:6379 answers PING in 90 ms.' },
        ],
      }),
    );
    await show([action()]);

    const dialog = await openDialog('Approve');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Approve' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Waits for: 10.0.0.2:6379 answers PING in 90 ms.',
    );
  });

  it('reads the proposals again when the plan changed', async () => {
    api.approveAction.mockRejectedValue(new ApiError('Conflict', 409, { reason: 'plan_changed' }));
    await show([action()]);
    api.listActions.mockClear();

    const dialog = await openDialog('Approve');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Approve' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'The proposal changed since it was shown.',
    );
    await waitFor(() => expect(api.listActions).toHaveBeenCalled());
  });

  it.each([
    ['no_plan', 'The hot shard has no plan any more, so this proposal ended.'],
    ['slots_moved', 'The hot shard no longer owns these slots, so this proposal ended.'],
    ['source_unhealthy', 'The hot shard is not a healthy primary now, so this proposal ended.'],
    ['target_unhealthy', 'A target shard is not a healthy primary now, so this proposal ended.'],
    [
      'policy_excludes',
      'The placement policy now excludes a shard or a slot of this proposal, so it ended.',
    ],
  ])('explains a proposal the recheck ended with %s', async (reason, text) => {
    api.approveAction.mockRejectedValue(new ApiError('Conflict', 409, { reason }));
    await show([action()]);

    const dialog = await openDialog('Approve');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Approve' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(text);
  });

  it('says the proposal ended when another move took one of its nodes first', async () => {
    const message = 'Another placement action holds a node of this plan, so this proposal ended.';
    api.approveAction.mockRejectedValue(
      new ApiError('Conflict', 409, { reason: 'not_proposed', state: 'expired', message }),
    );
    await show([action()]);
    api.listActions.mockClear();

    const dialog = await openDialog('Approve');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Approve' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(message);
    await waitFor(() => expect(api.listActions).toHaveBeenCalled());
  });

  it('says a proposal is no longer open when the server gives no reason', async () => {
    api.approveAction.mockRejectedValue(
      new ApiError('Conflict', 409, { reason: 'not_proposed', state: 'rejected' }),
    );
    await show([action()]);

    const dialog = await openDialog('Approve');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Approve' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'This proposal is no longer open.',
    );
  });

  it('shows the message of a server that refused the move', async () => {
    api.approveAction.mockRejectedValue(
      new ApiError('Bad Gateway', 502, { message: 'ERR slot 5 is migrating' }),
    );
    await show([action()]);

    const dialog = await openDialog('Approve');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Approve' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent('ERR slot 5 is migrating');
  });

  it('offers Cancel on a running action and sends it after a confirmation', async () => {
    api.cancelAction.mockResolvedValue({});
    await show([running]);

    const list = await screen.findByRole('list', { name: 'Running slot moves' });
    const item = within(list).getByRole('listitem');
    expect(item).toHaveTextContent('Running');
    fireEvent.click(within(item).getByRole('button', { name: 'Cancel' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel the move' }));

    await waitFor(() => expect(api.cancelAction).toHaveBeenCalledWith('conn-1', 'act-2'));
  });

  it('shows only the running moves, their Cancel and Resume outside Approve mode', async () => {
    await show([action(), running], PAUSED.getTime(), nodes, [], action().settingsSnapshot, false);

    const list = await screen.findByRole('list', { name: 'Running slot moves' });
    expect(within(list).getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Resume' })).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Proposed slot moves' })).not.toBeInTheDocument();
    expect(screen.queryByText('No slot move is proposed.')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  });

  it('offers no Pause outside Approve mode', async () => {
    await show([], null, nodes, [], action().settingsSnapshot, 'recommend');

    await waitFor(() => expect(api.listActions).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'Pause slot moves' })).not.toBeInTheDocument();
  });

  it('keeps Pause for a cluster set to Approve that runs below it', async () => {
    await show([action()], null, nodes, [], action().settingsSnapshot, 'recommend', 'approve');

    expect(await screen.findByRole('button', { name: 'Pause slot moves' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  });

  it('shows Pause in Auto and Resume while paused', async () => {
    await show([], null, nodes, [], action().settingsSnapshot, 'auto');
    expect(await screen.findByRole('button', { name: 'Pause slot moves' })).toBeInTheDocument();
  });

  it('shows Pause while nothing is proposed and sends it', async () => {
    api.pause.mockResolvedValue({ pausedAt: PAUSED.getTime() } as PlacementStatus);
    await show([]);

    fireEvent.click(await screen.findByRole('button', { name: 'Pause slot moves' }));

    await waitFor(() => expect(api.pause).toHaveBeenCalledWith('conn-1'));
  });

  it.each([
    ['Pause slot moves', null, 'pause'],
    ['Resume', PAUSED.getTime(), 'resume'],
  ] as const)('shows why %s failed', async (button, pausedAt, call) => {
    api[call].mockRejectedValue(new ApiError('Bad Gateway', 502, { message: 'Storage is down.' }));
    await show([], pausedAt);

    fireEvent.click(await screen.findByRole('button', { name: button }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Storage is down.');
  });

  it('says since when slot moves are paused and offers Resume', async () => {
    api.resume.mockResolvedValue({ pausedAt: null } as PlacementStatus);
    await show([action()], PAUSED.getTime());

    expect(await screen.findByText(`Paused since ${PAUSED_TIME}.`)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pause slot moves' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));

    await waitFor(() => expect(api.resume).toHaveBeenCalledWith('conn-1'));
  });

  it('lets a member see the proposals and the pause without acting on them', async () => {
    canMutate.mockReturnValue(false);
    await show([action(), running], PAUSED.getTime());

    expect(within(await proposals()).getByRole('listitem')).toHaveTextContent(
      'Move slots from 10.0.0.1:6379 to 10.0.0.2:6379.',
    );
    expect(screen.getByText(`Paused since ${PAUSED_TIME}.`)).toBeInTheDocument();
    for (const name of ['Approve', 'Reject', 'Cancel', 'Resume', 'Pause slot moves']) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    }
    expect(
      screen.getByText('Only an admin can approve, reject, cancel, roll back or pause slot moves.'),
    ).toBeInTheDocument();
  });

  describe('finished slot moves', () => {
    const NOW = new Date(2026, 10, 26, 14, 5).getTime();
    const ENDED = new Date(2026, 10, 26, 14, 2).getTime();

    const verdict = (overrides: Partial<PlacementVerdict> = {}): PlacementVerdict => ({
      verdict: 'pass',
      projectedDrop: 1.8,
      actualDrop: 1.7,
      nodeRatioBefore: 3,
      projectedNodeRatio: 1.2,
      measuredNodeRatio: 1.3,
      worse: [],
      carried: [],
      ...overrides,
    });

    const finished = (overrides: Partial<PlacementAction> = {}) =>
      action({
        id: 'act-3',
        state: 'succeeded',
        approvedAt: CREATED,
        startedAt: CREATED,
        endedAt: ENDED,
        verifiedAt: ENDED,
        approvedBy: { source: 'ui', userId: 'u1', email: null, via: 'session', tokenId: null },
        verdict: verdict(),
        ...overrides,
      });

    const finishedList = () => screen.findByRole('list', { name: 'Finished slot moves' });
    const finishedItem = async () => (await finishedList()).children[0] as HTMLElement;

    it('reads the slot moves that ended in the last two days', async () => {
      await show([]);

      await waitFor(() =>
        expect(api.listActions).toHaveBeenCalledWith(
          'conn-1',
          {
            states: [
              'succeeded',
              'ineffective',
              'inconclusive',
              'rolled_back',
              'rollback_blocked',
              'rollback_failed',
            ],
            from: NOW - 48 * 60 * 60_000,
          },
          expect.anything(),
        ),
      );
    });

    it('says a move helped as projected', async () => {
      await show([], null, nodes, [finished()]);

      const item = within(await finishedList()).getByRole('listitem');
      expect(item).toHaveTextContent('Move slots from 10.0.0.1:6379 to 10.0.0.2:6379.');
      expect(item).toHaveTextContent(
        'Helped as projected: from 3x to 1.3x the median (projected 1.2x).',
      );
    });

    it('says how long a move was measured', async () => {
      await show([], null, nodes, [
        finished({ verdict: verdict({ windowMinutes: 59 }) }),
        finished({
          id: 'act-4',
          state: 'inconclusive',
          verdict: verdict({ verdict: 'inconclusive', reason: 'no_samples', windowMinutes: 10 }),
        }),
      ]);

      const [passed, unjudged] = within(await finishedList()).getAllByRole('listitem');
      expect(passed).toHaveTextContent(
        'Helped as projected: from 3x to 1.3x the median (projected 1.2x). Measured over 59 minutes.',
      );
      expect(unjudged).toHaveTextContent(
        'Could not be judged: too few node reads in the window. Measured over 10 minutes.',
      );
    });

    it('leaves out how long a move was measured when nothing was', async () => {
      await show([], null, nodes, [
        finished({
          id: 'act-4',
          state: 'inconclusive',
          verdict: verdict({ verdict: 'inconclusive', reason: 'no_samples', windowMinutes: 0 }),
        }),
      ]);

      const item = within(await finishedList()).getByRole('listitem');
      expect(item).toHaveTextContent('Could not be judged: too few node reads in the window.');
      expect(item).not.toHaveTextContent('Measured over');
    });

    it('says a move did not help and offers an admin to roll it back', async () => {
      api.rollbackAction.mockResolvedValue({});
      api.previewRollback.mockResolvedValue({
        plan: {
          ...plan,
          moves: [{ ...plan.moves[0], ranges: [[0, 9]], slotCount: 10 }],
        },
      });
      await show([], null, nodes, [
        finished({
          state: 'ineffective',
          verdict: verdict({ verdict: 'ineffective', actualDrop: 0.2, measuredNodeRatio: 2.8 }),
        }),
      ]);

      const item = within(await finishedList()).getByRole('listitem');
      expect(item).toHaveTextContent(
        "Didn't help as projected: not rolled back. From 3x to 2.8x the median (projected 1.2x).",
      );
      fireEvent.click(within(item).getByRole('button', { name: 'Roll back' }));
      const dialog = screen.getByRole('dialog');
      expect(dialog).toHaveTextContent('Roll back this slot move?');
      expect(dialog).toHaveTextContent(
        'BetterDB moves these slots back to 10.0.0.1:6379. The rollback skips the hourly budget and the cooldown; the other safety checks still apply.',
      );
      expect(await within(dialog).findByRole('list', { name: 'Moves' })).toHaveTextContent(
        'Move slots 0-9 from 10.0.0.2:6379 back to 10.0.0.1:6379.',
      );
      expect(api.previewRollback).toHaveBeenCalledWith('conn-1', 'act-3', expect.anything());
      fireEvent.click(within(dialog).getByRole('button', { name: 'Roll back' }));

      await waitFor(() => expect(api.rollbackAction).toHaveBeenCalledWith('conn-1', 'act-3'));
    });

    it.each([
      [
        'ranges_moved',
        'Some of its slots moved again since, so moving them back would undo later moves.',
      ],
      ['too_old', 'It ended more than 24 hours ago.'],
      ['state', 'It was rolled back already, or it is not a move that can be rolled back.'],
    ])('explains a rollback the server refuses as %s', async (reason, text) => {
      api.rollbackAction.mockRejectedValue(new ApiError('Conflict', 409, { reason }));
      await show([], null, nodes, [finished()]);

      fireEvent.click(
        within(within(await finishedList()).getByRole('listitem')).getByRole('button', {
          name: 'Roll back',
        }),
      );
      const dialog = screen.getByRole('dialog');
      await within(dialog).findByRole('list', { name: 'Moves' });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Roll back' }));

      expect(await within(dialog).findByRole('alert')).toHaveTextContent(text);
    });

    it('shows what the safety checks wait for when a rollback is held back', async () => {
      api.rollbackAction.mockRejectedValue(
        new ApiError('Forbidden', 403, {
          blockedBy: 'gate',
          blockers: [{ kind: 'paused', scope: 'cluster', detail: 'Slot moves are paused.' }],
        }),
      );
      await show([], null, nodes, [finished()]);

      fireEvent.click(
        within(within(await finishedList()).getByRole('listitem')).getByRole('button', {
          name: 'Roll back',
        }),
      );
      const dialog = screen.getByRole('dialog');
      await within(dialog).findByRole('list', { name: 'Moves' });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Roll back' }));

      expect(await within(dialog).findByRole('alert')).toHaveTextContent(
        'Waits for: Slot moves are paused.',
      );
    });

    it('lists what got worse on a move that was kept', async () => {
      await show([], null, nodes, [
        finished({
          verdict: verdict({
            verdict: 'worse',
            worse: [
              { nodeId: TARGET, rule: 'node_cpu_limit', value: 950_000, limit: 800_000 },
              { nodeId: TARGET, rule: 'trigger_ratio', value: 2.5, limit: 2 },
              { nodeId: SOURCE, rule: 'ping', value: 80, limit: 50 },
            ],
          }),
        }),
      ]);

      const item = await finishedItem();
      expect(item).toHaveTextContent('Made things worse: not rolled back.');
      const worse = within(item).getByRole('list', { name: 'What got worse' });
      expect(
        within(worse)
          .getAllByRole('listitem')
          .map((row) => row.textContent),
      ).toEqual([
        '10.0.0.2:6379: 0.95 of a core, over the 0.8 limit.',
        '10.0.0.2:6379: 2.5x the median, over the 2x trigger.',
        '10.0.0.1:6379: PING 80 ms, over 50 ms.',
      ]);
      expect(within(item).getByRole('button', { name: 'Roll back' })).toBeEnabled();
    });

    it('says why the rollback preview could not be read', async () => {
      api.previewRollback.mockRejectedValue(
        new ApiError('Conflict', 409, { reason: 'ranges_moved' }),
      );
      await show([], null, nodes, [finished()]);

      fireEvent.click(within(await finishedItem()).getByRole('button', { name: 'Roll back' }));
      const dialog = screen.getByRole('dialog');

      expect(await within(dialog).findByRole('alert')).toHaveTextContent(
        'Some of its slots moved again since, so moving them back would undo later moves.',
      );
      expect(within(dialog).getByRole('button', { name: 'Roll back' })).toBeDisabled();
    });

    it('offers no rollback in Observe, which stops one in progress', async () => {
      await show([], null, nodes, [finished()], action().settingsSnapshot, 'observe');

      const item = await finishedItem();
      expect(item).toHaveTextContent('Helped as projected');
      expect(within(item).queryByRole('button', { name: /Roll back/ })).not.toBeInTheDocument();
    });

    it('says a node did not answer PING when its PINGs failed', async () => {
      await show([], null, nodes, [
        finished({
          verdict: verdict({
            verdict: 'worse',
            worse: [{ nodeId: SOURCE, rule: 'ping', value: 900, limit: 50, failed: true }],
          }),
        }),
      ]);

      const item = await finishedItem();
      expect(
        within(within(item).getByRole('list', { name: 'What got worse' }))
          .getAllByRole('listitem')
          .map((row) => row.textContent),
      ).toEqual(['10.0.0.1:6379: did not answer PING.']);
    });

    describe('clients that did not follow the move', () => {
      const row = {
        nodeId: SOURCE,
        movedPerSecond: 1240.4,
        beforePerSecond: 0,
        commandsPerSecond: 19_000,
        shareOfRequests: 0.06,
        lastThirdPerSecond: 1200,
        sustained: true,
      };

      it('says which node kept getting requests for slots it gave up', async () => {
        await show([], null, nodes, [
          finished({ verdict: verdict({ verdict: 'pass', redirects: [row] }) }),
        ]);

        const list = within(await finishedItem()).getByRole('list', {
          name: 'Clients that did not follow the move',
        });
        expect(list).toHaveTextContent(
          'Clients kept sending 1240 requests/s to 10.0.0.1:6379 for slots it gave up (6.0% of its requests) through the window.',
        );
      });

      it('says nothing for a row that was not sustained', async () => {
        await show([], null, nodes, [
          finished({
            verdict: verdict({ verdict: 'pass', redirects: [{ ...row, sustained: false }] }),
          }),
        ]);

        await finishedItem();
        expect(
          screen.queryByRole('list', { name: 'Clients that did not follow the move' }),
        ).not.toBeInTheDocument();
      });

      it('says nothing for a verdict without redirects', async () => {
        await show([], null, nodes, [finished()]);

        await finishedItem();
        expect(
          screen.queryByRole('list', { name: 'Clients that did not follow the move' }),
        ).not.toBeInTheDocument();
      });
    });

    it.each([
      ['rolled_back', 'Made things worse: rolled back.', null],
      [
        'rollback_failed',
        'Made things worse: the rollback failed. Not sent: the rollback failed.',
        'Roll back again',
      ],
      [
        'rollback_blocked',
        'Made things worse: the rollback was blocked. Not sent: the rollback failed.',
        'Roll back again',
      ],
    ] as const)(
      'says how the rollback of a worse move ended as %s',
      async (state, text, button) => {
        await show([], null, nodes, [
          finished({
            state,
            rolledBackBy: 'act-4',
            message: state === 'rolled_back' ? null : 'Not sent: the rollback failed.',
            verdict: verdict({
              verdict: 'worse',
              worse: [{ nodeId: TARGET, rule: 'ping', value: 80, limit: 50 }],
            }),
          }),
        ]);

        const item = await finishedItem();
        expect(item).toHaveTextContent(text);
        expect(within(item).getByRole('list', { name: 'What got worse' })).toHaveTextContent(
          '10.0.0.2:6379: PING 80 ms, over 50 ms.',
        );
        expect(
          within(item)
            .queryAllByRole('button', { name: /Roll back/ })
            .map((each) => each.textContent),
        ).toEqual(button ? [button] : []);
      },
    );

    it.each([
      ['no_samples', 'Could not be judged: too few node reads in the window.'],
      ['node_unlisted', 'Could not be judged: a node of the move left the cluster.'],
      ['cluster_moved', 'Could not be judged: the load of the shards outside the move changed.'],
    ] as const)('says why a move could not be judged (%s)', async (reason, text) => {
      await show([], null, nodes, [
        finished({ state: 'inconclusive', verdict: verdict({ verdict: 'inconclusive', reason }) }),
      ]);

      const item = within(await finishedList()).getByRole('listitem');
      expect(item).toHaveTextContent(text);
      expect(within(item).queryByRole('button', { name: 'Roll back' })).not.toBeInTheDocument();
    });

    it('says an automatic rollback that never started moved nothing back', async () => {
      await show([], null, nodes, [
        finished({
          id: 'act-4',
          kind: 'rollback',
          rollbackOf: 'act-3',
          state: 'rollback_failed',
          verdict: null,
          plan: { ...plan, moves: [] },
          message: 'The rollback could not be started within 30 minutes.',
        }),
      ]);

      const item = within(await finishedList()).getByRole('listitem');
      expect(item).toHaveTextContent('No slots were moved back to 10.0.0.1:6379.');
      expect(item).not.toHaveTextContent('from .');
    });

    it('describes a rollback by its own action and how it ended', async () => {
      await show([], null, nodes, [
        finished({
          id: 'act-4',
          kind: 'rollback',
          rollbackOf: 'act-3',
          state: 'rolled_back',
          verdict: null,
        }),
        finished({ rolledBackBy: 'act-4' }),
      ]);

      const items = within(await finishedList()).getAllByRole('listitem');
      expect(items[0]).toHaveTextContent('Move slots back to 10.0.0.1:6379 from 10.0.0.2:6379.');
      expect(items[0]).toHaveTextContent('Every slot is back on its source.');
      expect(items[1]).toHaveTextContent('Rolled back on request.');
      for (const item of items) {
        expect(within(item).queryByRole('button', { name: 'Roll back' })).not.toBeInTheDocument();
      }
    });

    it.each([
      ['rollback_failed', 'The rollback on request failed.'],
      ['rollback_blocked', 'The rollback on request was blocked.'],
    ] as const)(
      'says the rollback on request ended %s and offers it again',
      async (state, text) => {
        await show([], null, nodes, [
          finished({ id: 'act-4', kind: 'rollback', rollbackOf: 'act-3', state, verdict: null }),
          finished({ rolledBackBy: 'act-4' }),
        ]);

        const original = within(await finishedList()).getAllByRole('listitem')[1];
        expect(original).toHaveTextContent(text);
        expect(original).not.toHaveTextContent('Rolled back on request.');
        expect(within(original).getByRole('button', { name: 'Roll back again' })).toBeEnabled();
      },
    );

    it('does not say a rollback ended while its record is not read yet', async () => {
      await show([], null, nodes, [
        finished({ rolledBackBy: 'act-4' }),
        finished({
          id: 'act-5',
          state: 'succeeded',
          rolledBackBy: 'act-6',
          verdict: verdict({ verdict: 'worse' }),
        }),
      ]);

      const [passed, worse] = within(await finishedList()).getAllByRole('listitem');
      expect(passed).toHaveTextContent(
        'Helped as projected: from 3x to 1.3x the median (projected 1.2x). A rollback was requested.',
      );
      expect(worse).toHaveTextContent('Made things worse: a rollback was requested.');
      for (const item of [passed, worse]) {
        expect(item).not.toHaveTextContent('Rolled back on request');
        expect(item).not.toHaveTextContent('rolled back on request');
      }
    });

    it('says a move is rolling back on request while its rollback runs', async () => {
      await show(
        [finished({ id: 'act-4', kind: 'rollback', rollbackOf: 'act-3', state: 'running' })],
        null,
        nodes,
        [finished({ rolledBackBy: 'act-4' })],
      );

      const original = within(await finishedList()).getByRole('listitem');
      expect(original).toHaveTextContent('Rolling back on request.');
      expect(within(original).queryByRole('button', { name: 'Roll back' })).not.toBeInTheDocument();
    });

    it('offers no rollback for a move that ended more than 24 hours ago', async () => {
      await show([], null, nodes, [finished({ endedAt: NOW - 24 * 60 * 60_000 - 1 })]);

      const item = within(await finishedList()).getByRole('listitem');
      expect(within(item).queryByRole('button', { name: 'Roll back' })).not.toBeInTheDocument();
    });

    it('lets a member see the finished moves without rolling them back', async () => {
      canMutate.mockReturnValue(false);
      await show([], null, nodes, [finished()]);

      const item = within(await finishedList()).getByRole('listitem');
      expect(item).toHaveTextContent('Helped as projected');
      expect(within(item).queryByRole('button', { name: 'Roll back' })).not.toBeInTheDocument();
    });
  });
});
