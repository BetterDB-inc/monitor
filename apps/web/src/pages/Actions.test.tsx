import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import type {
  ActionKindStatus,
  ActionView,
  InboxItem,
  InboxPage,
  OperatorConfigPayload,
} from '@betterdb/shared';
import { ApiError } from '../api/client';

const { api, access } = vi.hoisted(() => ({
  api: {
    kinds: vi.fn(),
    setMode: vi.fn(),
    inbox: vi.fn(),
    get: vi.fn(),
    approve: vi.fn(),
    reject: vi.fn(),
    revert: vi.fn(),
    ignores: vi.fn(),
    ignore: vi.fn(),
    removeIgnore: vi.fn(),
    operatorDrift: vi.fn(),
  },
  access: { canMutate: true, licensed: true, managed: false },
}));

vi.mock('../api/actions', () => ({ actionsApi: api }));
vi.mock('../hooks/useConnection', () => ({
  useConnection: () => ({
    currentConnection: { id: 'conn-1' },
    connections: [
      {
        id: 'conn-1',
        ...(access.managed
          ? { managedBy: { kind: 'hyperspike', namespace: 'drift', name: 'vk' } }
          : {}),
      },
    ],
    refreshConnections: vi.fn(),
  }),
}));
vi.mock('../hooks/useLicense', () => ({
  useLicense: () => ({ hasFeature: () => access.licensed }),
}));
vi.mock('../hooks/useCanMutate', () => ({ useCanMutate: () => access.canMutate }));

import { Actions } from './Actions';
import { PERSIST_LABEL, PERSIST_NOTE } from '../components/pages/actions/ActionCard';

const ID = 'act:11111111-aaaa';

function view(overrides: Partial<ActionView> = {}): ActionView {
  return {
    id: ID,
    connectionId: 'conn-1',
    kind: 'config_set',
    state: 'proposed',
    modeAtCreation: 'approve',
    findingKey: 'config:p',
    title: 'Set p to yes on every node',
    reason: 'The hazard says so.',
    nodeIds: ['n1', 'n2'],
    commands: [
      { nodeId: 'n1', address: '10.0.0.1:6379', command: 'CONFIG SET p yes' },
      { nodeId: 'n2', address: '10.0.0.2:6379', command: 'CONFIG SET p yes' },
    ],
    payload: {
      source: 'hazard',
      hazardId: 'h',
      parameter: 'p',
      target: 'yes',
      persist: false,
      nodes: [],
    },
    gateDecisions: [],
    proposedBy: 'system',
    approvedBy: null,
    rejectedReason: null,
    result: null,
    revertOf: null,
    revertedBy: null,
    createdAt: Date.now() - 60_000,
    approvedAt: null,
    startedAt: null,
    endedAt: null,
    expiresAt: Date.now() + 1_000_000,
    message: null,
    gate: { allowed: true, blockers: [], warnings: [], checkedAt: 1 },
    revertible: false,
    ignoreKey: null,
    ignoreLabel: null,
    ...overrides,
  };
}

function actionItem(action: ActionView): InboxItem {
  return {
    id: `action:${action.id}`,
    source: 'action',
    sourceId: action.id,
    connectionId: 'conn-1',
    kind: action.kind,
    kindLabel: 'Apply a recommended config change',
    title: action.title,
    reason: action.reason,
    state: action.state,
    open: ['proposed', 'approved', 'running'].includes(action.state),
    createdAt: action.createdAt,
    expiresAt: action.expiresAt,
    decidable: action.state === 'proposed',
    link: `/actions?id=${encodeURIComponent(action.id)}`,
    action,
  };
}

const placementItem: InboxItem = {
  id: 'placement:p1',
  source: 'placement',
  sourceId: 'p1',
  connectionId: 'conn-1',
  kind: 'slot_move',
  kindLabel: 'Slot move',
  title: 'Move slots off shard abcdef12',
  reason: null,
  state: 'proposed',
  open: true,
  createdAt: Date.now() - 120_000,
  expiresAt: null,
  decidable: false,
  link: '/cluster',
  action: null,
};

function kind(overrides: Partial<ActionKindStatus> = {}): ActionKindStatus {
  return {
    kind: 'config_set',
    label: 'Apply a recommended config change',
    description: 'Sets a config parameter.',
    backedBy: 'actions',
    mode: 'approve',
    effectiveMode: 'approve',
    selectableModes: ['observe', 'recommend', 'approve'],
    support: { issues: [], maxMode: 'approve' },
    settingsLink: null,
    modeCeiling: 'auto',
    autoOptIn: null,
    autoDrop: null,
    connectionName: 'prod',
    connectionAddress: '10.0.0.1:6379',
    autoPaceHold: null,
    ...overrides,
  };
}

const operatorPayload: OperatorConfigPayload = {
  operator: 'hyperspike',
  mode: 'add_to_cr',
  namespace: 'drift',
  name: 'vk',
  directive: 'slowlog-max-len',
  value: null,
  candidates: [
    { value: '256', extraConfigAfter: '', diff: '+slowlog-max-len 256' },
    { value: '512', extraConfigAfter: '', diff: '+slowlog-max-len 512' },
  ],
  expected: '128',
  drift: [
    { pod: 'vk-1', nodeId: 'n1', address: '10.0.0.1:6379', live: '256' },
    { pod: 'vk-2', nodeId: 'n2', address: '10.0.0.2:6379', live: '512' },
  ],
  nodes: ['1', '2', '3'].map((n) => ({ nodeId: `n${n}`, address: `10.0.0.${n}:6379` })),
  applies: 'restart',
  operatorVersion: 'v0.5.4',
  extraConfigBefore: '',
  previous: null,
  reconciledBy: null,
  patchAnyway: false,
};

// What revert() makes of a patch that added slowlog-max-len 256: the line set back to 128.
const ROLLBACK_CANDIDATE = {
  value: '128',
  extraConfigAfter: 'slowlog-max-len 128\n',
  diff: '@@ -1,1 +1,1 @@\n-slowlog-max-len 256\n+slowlog-max-len 128',
};

function operatorView(
  payload: Partial<OperatorConfigPayload> = {},
  overrides: Partial<ActionView> = {},
): ActionView {
  return view({
    kind: 'operator_config',
    title: 'Add slowlog-max-len to the Valkey resource',
    nodeIds: ['n1', 'n2', 'n3'],
    commands: [
      {
        nodeId: 'resource',
        address: 'valkey drift/vk',
        command: 'PATCH spec.extraConfig: slowlog-max-len <value picked at approval>',
      },
    ],
    payload: { ...operatorPayload, ...payload },
    ...overrides,
  });
}

function showOnly(action: ActionView) {
  api.inbox.mockImplementation((_id: string, params: { open: boolean }) =>
    Promise.resolve(page(params.open ? [actionItem(action)] : [])),
  );
  api.get.mockResolvedValue(action);
}

const page = (items: InboxItem[]): InboxPage => ({
  items,
  nextCursor: null,
  openCount: items.filter((item) => item.open).length,
});

function renderPage(url = '/actions') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rendered = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[url]}>
        <Actions />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...rendered, client };
}

describe('Actions page', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    access.canMutate = true;
    access.licensed = true;
    access.managed = false;
    api.kinds.mockResolvedValue([kind()]);
    api.inbox.mockImplementation((_id: string, params: { open: boolean }) =>
      Promise.resolve(params.open ? page([placementItem, actionItem(view())]) : page([])),
    );
    api.get.mockResolvedValue(view());
    api.approve.mockResolvedValue(view({ state: 'approved' }));
    api.reject.mockResolvedValue(view({ state: 'rejected' }));
    api.revert.mockResolvedValue({ original: view(), revert: view() });
    api.setMode.mockResolvedValue(kind());
    api.ignores.mockResolvedValue([]);
    api.ignore.mockResolvedValue({});
    api.operatorDrift.mockResolvedValue({ status: 'not_managed', entries: [] });
    api.removeIgnore.mockResolvedValue({ removed: true });
  });

  describe('inbox', () => {
    it('lists generic actions with their commands and other pipelines with a review link', async () => {
      renderPage();
      expect(await screen.findByText('Set p to yes on every node')).toBeInTheDocument();
      expect(screen.getByTestId('action-commands')).toHaveTextContent(
        /10\.0\.0\.1:6379\s+CONFIG SET p yes/,
      );
      expect(screen.getByText('Move slots off shard abcdef12')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Review' })).toHaveAttribute('href', '/cluster');
    });

    it('says when nothing is waiting', async () => {
      api.inbox.mockResolvedValue(page([]));
      renderPage();
      expect(await screen.findByText('Nothing is waiting for a decision.')).toBeInTheDocument();
    });

    it('confirms an approval with the commands and node count, sending the persist choice', async () => {
      renderPage();
      await screen.findByText('Set p to yes on every node');
      fireEvent.click(screen.getByRole('checkbox'));
      fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent('stops at the first failure');
      expect(within(dialog).getByTestId('action-commands')).toHaveTextContent('CONFIG SET p yes');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Run on 2 nodes' }));
      await waitFor(() =>
        expect(api.approve).toHaveBeenCalledWith('conn-1', ID, { persist: true }),
      );
    });

    it('sends persist false when the box is left unchecked', async () => {
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Run on 2 nodes' }));
      await waitFor(() =>
        expect(api.approve).toHaveBeenCalledWith('conn-1', ID, { persist: false }),
      );
    });

    it('keeps the persist choice of a revert, offering no checkbox', async () => {
      const revert = view({
        revertOf: 'act:original',
        payload: { ...view().payload, persist: true } as ActionView['payload'],
      });
      api.inbox.mockResolvedValue(page([actionItem(revert)]));
      api.get.mockResolvedValue(revert);
      renderPage();
      await screen.findByText('Set p to yes on every node');
      expect(screen.queryByRole('checkbox')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Run on 2 nodes' }));
      await waitFor(() => expect(api.approve).toHaveBeenCalledWith('conn-1', ID, {}));
    });

    it('lets a revert be approved while its kind is in Recommend mode', async () => {
      const revert = view({ revertOf: 'act:original' });
      api.kinds.mockResolvedValue([kind({ mode: 'recommend', effectiveMode: 'recommend' })]);
      api.inbox.mockResolvedValue(page([actionItem(revert)]));
      api.get.mockResolvedValue(revert);
      renderPage();
      await screen.findByText('Set p to yes on every node');
      expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
    });

    it('disables Approve in Recommend mode with the reason', async () => {
      api.kinds.mockResolvedValue([kind({ mode: 'recommend', effectiveMode: 'recommend' })]);
      renderPage();
      expect(
        await screen.findByText(
          'This kind is in Recommend mode. Change it in Settings to run actions.',
        ),
      ).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    });

    it('disables Approve when the gate blocks, showing each blocker', async () => {
      api.get.mockResolvedValue(
        view({
          gate: {
            allowed: false,
            blockers: [
              {
                kind: 'unhealthy_node',
                nodeId: 'n2',
                detail: 'Node n2 cannot be reached or is failing.',
              },
            ],
            warnings: [],
            checkedAt: 1,
          },
        }),
      );
      renderPage();
      expect(
        await screen.findByText('Node n2 cannot be reached or is failing.'),
      ).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    });

    it('says what an approved action is waiting for', async () => {
      const held = view({
        state: 'approved',
        approvedAt: Date.now(),
        gate: {
          allowed: false,
          blockers: [
            {
              kind: 'placement_open',
              detail: 'A slot move is proposed or running on these nodes.',
            },
          ],
          warnings: [],
          checkedAt: 1,
        },
      });
      api.inbox.mockResolvedValue({ items: [actionItem(held)], nextCursor: null, openCount: 1 });
      api.get.mockResolvedValue(held);
      renderPage();
      expect(await screen.findByTestId('action-held')).toHaveTextContent(
        'A slot move is proposed or running on these nodes.',
      );
      expect(screen.getAllByText('Waiting to run').length).toBeGreaterThan(0);
    });

    it('says when Auto approved an action', async () => {
      const started = view({ state: 'running', approvedAt: Date.now(), startedBy: 'auto' });
      api.inbox.mockResolvedValue({ items: [actionItem(started)], nextCursor: null, openCount: 1 });
      api.get.mockResolvedValue(started);
      renderPage();
      expect((await screen.findAllByText('Approved by Auto')).length).toBeGreaterThan(0);
    });

    it('says Auto starts a proposal of a kind in Auto', async () => {
      api.kinds.mockResolvedValue([kind({ mode: 'auto', effectiveMode: 'auto' })]);
      renderPage();
      expect(await screen.findByTestId('action-auto-note')).toHaveTextContent(
        'Auto starts this on its next check.',
      );
    });

    it('says what holds Auto from starting a proposal', async () => {
      api.kinds.mockResolvedValue([
        kind({
          mode: 'auto',
          effectiveMode: 'auto',
          autoPaceHold: 'Another action Auto started on this cluster has not ended yet.',
        }),
      ]);
      renderPage();
      expect(await screen.findByTestId('action-auto-note')).toHaveTextContent(
        'Auto holds this: Another action Auto started on this cluster has not ended yet.',
      );
    });

    it('says nothing about Auto for a kind in Approve', async () => {
      renderPage();
      await screen.findByRole('button', { name: 'Approve' });
      expect(screen.queryByTestId('action-auto-note')).not.toBeInTheDocument();
    });

    it('says an action Auto approved ends Blocked 10 minutes after the approval', async () => {
      const held = view({
        state: 'approved',
        approvedAt: Date.now(),
        startedBy: 'auto',
        gate: {
          allowed: false,
          blockers: [{ kind: 'placement_open', detail: 'A slot move is running.' }],
          warnings: [],
          checkedAt: 1,
        },
      });
      api.inbox.mockResolvedValue({ items: [actionItem(held)], nextCursor: null, openCount: 1 });
      api.get.mockResolvedValue(held);
      renderPage();
      expect(await screen.findByTestId('action-held')).toHaveTextContent(
        '10 minutes after Auto approved it',
      );
    });

    it('loads the next page of the open inbox', async () => {
      const second = view({
        id: 'act:22222222-2222-4222-8222-222222222222',
        title: 'Second page item',
      });
      api.inbox.mockImplementation((_id: string, params: { open: boolean; cursor?: string }) =>
        Promise.resolve(
          params.cursor
            ? { items: [actionItem(second)], nextCursor: null, openCount: 2 }
            : { items: [actionItem(view())], nextCursor: 'next', openCount: 2 },
        ),
      );
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
      expect(await screen.findByText('Second page item')).toBeInTheDocument();
      expect(api.inbox).toHaveBeenCalledWith(
        'conn-1',
        expect.objectContaining({ open: true, cursor: 'next' }),
        expect.anything(),
      );
    });

    it('cancels an approved action before it runs', async () => {
      const waiting = view({ state: 'approved', approvedAt: Date.now() });
      api.inbox.mockResolvedValue({ items: [actionItem(waiting)], nextCursor: null, openCount: 1 });
      api.get.mockResolvedValue(waiting);
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: 'Cancel this action' }));
      await waitFor(() =>
        expect(api.reject).toHaveBeenCalledWith('conn-1', ID, undefined, undefined),
      );
    });

    it('disables both buttons for a member', async () => {
      access.canMutate = false;
      renderPage();
      await screen.findByText('Set p to yes on every node');
      expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Reject' })).toBeDisabled();
    });

    it('shows the blockers of a refused approval in the card', async () => {
      api.approve.mockRejectedValue(
        new ApiError('Forbidden', 403, {
          blockedBy: 'node_locked',
          blockers: [
            {
              kind: 'node_locked',
              nodeId: 'n1',
              detail: 'Another action (act:x) is running on node n1.',
            },
          ],
        }),
      );
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Run on 2 nodes' }));
      const refused = await screen.findByTestId('action-refused');
      expect(refused).toHaveTextContent('Another action (act:x) is running on node n1.');
    });

    it('rejects with a reason', async () => {
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: 'Reject' }));
      fireEvent.change(screen.getByLabelText('Reason for rejecting'), {
        target: { value: 'Not today' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Confirm reject' }));
      await waitFor(() =>
        expect(api.reject).toHaveBeenCalledWith('conn-1', ID, 'Not today', undefined),
      );
      expect(screen.queryByText(/Stop proposing this for/)).toBeNull();
    });

    const drift = view({
      title: 'Set loglevel to notice on 10.0.0.3:6379',
      findingKey: 'drift:loglevel:a:b',
      ignoreKey: 'loglevel',
      payload: {
        source: 'drift',
        parameter: 'loglevel',
        target: 'notice',
        persist: false,
        nodes: [{ nodeId: 'n3', address: '10.0.0.3:6379', current: 'debug' }],
      },
    });

    it('rejects a drift fix and stops proposing it when asked', async () => {
      api.inbox.mockResolvedValue(page([actionItem(drift)]));
      api.get.mockResolvedValue(drift);
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: 'Reject' }));
      const stop = screen.getByRole('checkbox', {
        name: 'Stop proposing this for loglevel on this cluster',
      });
      fireEvent.click(stop);
      fireEvent.click(screen.getByRole('button', { name: 'Confirm reject' }));
      await waitFor(() => expect(api.reject).toHaveBeenCalledWith('conn-1', ID, undefined, true));
    });

    it('names every name an ignore covers on the stop-proposing choice', async () => {
      const pair = {
        ...drift,
        ignoreKey: 'commandlog-slow-execution-max-len',
        ignoreLabel: 'commandlog-slow-execution-max-len (slowlog-max-len)',
      };
      api.inbox.mockResolvedValue(page([actionItem(pair)]));
      api.get.mockResolvedValue(pair);
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: 'Reject' }));
      expect(
        screen.getByRole('checkbox', {
          name: 'Stop proposing this for commandlog-slow-execution-max-len (slowlog-max-len) on this cluster',
        }),
      ).toBeInTheDocument();
    });

    it('says a drift fix goes on past a node it leaves alone', async () => {
      api.inbox.mockResolvedValue(page([actionItem(drift)]));
      api.get.mockResolvedValue(drift);
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent('is left alone and the others still run');
      expect(dialog).not.toHaveTextContent('stops at the first failure');
    });

    it('forgets the stop-proposing choice when the reject form is cancelled', async () => {
      api.inbox.mockResolvedValue(page([actionItem(drift)]));
      api.get.mockResolvedValue(drift);
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: 'Reject' }));
      fireEvent.click(
        screen.getByRole('checkbox', { name: 'Stop proposing this for loglevel on this cluster' }),
      );
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
      expect(
        screen.getByRole('checkbox', { name: 'Stop proposing this for loglevel on this cluster' }),
      ).not.toBeChecked();
      fireEvent.click(screen.getByRole('button', { name: 'Confirm reject' }));
      await waitFor(() =>
        expect(api.reject).toHaveBeenCalledWith('conn-1', ID, undefined, undefined),
      );
    });

    it('says what CONFIG REWRITE writes next to its checkbox', async () => {
      renderPage();
      await screen.findByText('Set p to yes on every node');
      expect(screen.getByText(PERSIST_LABEL)).toBeInTheDocument();
      expect(screen.getByText(PERSIST_NOTE)).toBeInTheDocument();
      expect(PERSIST_NOTE).toContain("writes the node's whole running configuration");
      expect(PERSIST_NOTE).toContain('a Helm chart owns the configuration');
    });

    it('shows per-node results while an action runs', async () => {
      const running = view({
        state: 'running',
        result: {
          verified: false,
          warnings: [],
          nodes: [
            {
              nodeId: 'n1',
              address: '10.0.0.1:6379',
              status: 'done',
              message: null,
              before: 'no',
              after: 'yes',
              at: 1,
            },
          ],
        },
      });
      api.inbox.mockResolvedValue(page([actionItem(running)]));
      api.get.mockResolvedValue(running);
      renderPage();
      expect(await screen.findByText('Running', { selector: 'p' })).toBeInTheDocument();
      expect(screen.getByTestId('action-node-results')).toHaveTextContent(
        '10.0.0.1:6379: done (no → yes)',
      );
    });
  });

  describe('operator_config', () => {
    it('sends the picked value and the patch-anyway choice, naming the nodes the patch reaches', async () => {
      showOnly(operatorView({ reconciledBy: 'Argo CD' }));
      renderPage();
      await screen.findByText('Add slowlog-max-len to the Valkey resource');
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
      let dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent('patches spec.extraConfig of the Valkey resource once');
      expect(dialog).not.toHaveTextContent('stops at the first failure');
      expect(dialog).toHaveTextContent('Patch the resource anyway is not ticked');
      expect(
        within(dialog).getByRole('button', { name: 'Patch the resource (reaches 3 nodes)' }),
      ).toBeDisabled();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

      fireEvent.click(screen.getByRole('radio', { name: /512/ }));
      fireEvent.click(screen.getByRole('checkbox', { name: 'Patch the resource anyway' }));
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
      dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent('Patch the resource anyway is ticked');
      fireEvent.click(
        within(dialog).getByRole('button', { name: 'Patch the resource (reaches 3 nodes)' }),
      );
      await waitFor(() =>
        expect(api.approve).toHaveBeenCalledWith('conn-1', ID, {
          value: '512',
          patchAnyway: true,
        }),
      );
    });

    it('keeps the patch button off while patch anyway is not ticked for a managed resource', async () => {
      showOnly(operatorView({ value: '256', reconciledBy: 'Argo CD' }));
      renderPage();
      await screen.findByText('Add slowlog-max-len to the Valkey resource');
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
      const dialog = await screen.findByRole('dialog');
      expect(
        within(dialog).getByRole('button', { name: 'Patch the resource (reaches 3 nodes)' }),
      ).toBeDisabled();
      expect(dialog).toHaveTextContent('tick the box on the card');
    });

    it('lets the value be picked in the dialog and shows it in the command', async () => {
      showOnly(operatorView());
      renderPage();
      await screen.findByText('Add slowlog-max-len to the Valkey resource');
      expect(screen.getByTestId('action-commands')).toHaveTextContent('<value picked at approval>');
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
      const dialog = await screen.findByRole('dialog');
      const patch = within(dialog).getByRole('button', {
        name: 'Patch the resource (reaches 3 nodes)',
      });
      expect(patch).toBeDisabled();
      fireEvent.click(within(dialog).getByRole('radio', { name: /256/ }));
      expect(patch).toBeEnabled();
      expect(within(dialog).getByTestId('action-commands')).toHaveTextContent(
        'PATCH spec.extraConfig: slowlog-max-len 256',
      );
      expect(within(dialog).getByTestId('operator-config-diff')).toHaveTextContent(
        '+slowlog-max-len 256',
      );
      fireEvent.click(patch);
      await waitFor(() =>
        expect(api.approve).toHaveBeenCalledWith('conn-1', ID, {
          value: '256',
          patchAnyway: false,
        }),
      );
    });

    it('shows the approved value in the command of an approved patch', async () => {
      showOnly(operatorView({ value: '512' }, { state: 'approved' }));
      renderPage();
      await screen.findByText('Add slowlog-max-len to the Valkey resource');
      expect(screen.getByTestId('action-commands')).toHaveTextContent(
        'PATCH spec.extraConfig: slowlog-max-len 512',
      );
    });

    it('says a patch anyway may restart every pod if the tool removes the line', async () => {
      showOnly(operatorView({ value: '256', reconciledBy: 'Argo CD' }));
      renderPage();
      await screen.findByText('Add slowlog-max-len to the Valkey resource');
      fireEvent.click(screen.getByRole('checkbox', { name: 'Patch the resource anyway' }));
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByTestId('operator-config-anyway')).toHaveTextContent(
        'removes the line BetterDB added, the operator restarts every pod',
      );
    });

    it('does not ask a rollback to patch anyway', async () => {
      showOnly(
        operatorView(
          {
            value: '128',
            candidates: [ROLLBACK_CANDIDATE],
            drift: [],
            reconciledBy: 'Argo CD',
            rollbackFrom: '256',
          },
          { revertOf: 'act:original' },
        ),
      );
      renderPage();
      await screen.findByText('Add slowlog-max-len to the Valkey resource');
      expect(screen.getByTestId('operator-config')).toHaveTextContent('Sets it back on every node');
      expect(screen.getByTestId('operator-config-diff')).toHaveTextContent('+slowlog-max-len 128');
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
      const dialog = await screen.findByRole('dialog');
      const note = within(dialog).getByTestId('operator-config-anyway');
      expect(note).toHaveTextContent("This undoes BetterDB's own patch");
      expect(note).not.toHaveTextContent('Patch the resource anyway');
      expect(within(dialog).queryByRole('checkbox')).toBeNull();
    });

    it('sends neither a value nor patch-anyway for a revert', async () => {
      showOnly(
        operatorView(
          { value: '128', candidates: [ROLLBACK_CANDIDATE], rollbackFrom: '256' },
          { revertOf: 'act:original' },
        ),
      );
      renderPage();
      await screen.findByText('Add slowlog-max-len to the Valkey resource');
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
      fireEvent.click(
        await screen.findByRole('button', { name: 'Patch the resource (reaches 3 nodes)' }),
      );
      await waitFor(() => expect(api.approve).toHaveBeenCalledWith('conn-1', ID, {}));
    });

    it('sets one node back with a command it reads back', async () => {
      showOnly(
        operatorView(
          {
            mode: 'revert_node',
            value: '128',
            candidates: [],
            drift: [operatorPayload.drift[0]],
            nodes: [operatorPayload.nodes[0]],
          },
          {
            nodeIds: ['n1'],
            commands: [
              { nodeId: 'n1', address: '10.0.0.1:6379', command: 'CONFIG SET slowlog-max-len 128' },
            ],
          },
        ),
      );
      renderPage();
      await screen.findByText('Add slowlog-max-len to the Valkey resource');
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent('reads the value back');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Run on 1 node' }));
      await waitFor(() => expect(api.approve).toHaveBeenCalledWith('conn-1', ID, {}));
    });
  });

  describe('on an operator-managed connection', () => {
    beforeEach(() => {
      access.managed = true;
    });

    it.each(['config_set', 'config_tune'] as const)(
      'offers no CONFIG REWRITE for %s and sends no persist',
      async (kindName) => {
        showOnly(view({ kind: kindName }));
        renderPage();
        await screen.findByText('Set p to yes on every node');
        expect(screen.queryByText(PERSIST_LABEL)).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
        const dialog = await screen.findByRole('dialog');
        expect(dialog).toHaveTextContent('It will not write the config file.');
        fireEvent.click(within(dialog).getByRole('button', { name: 'Run on 2 nodes' }));
        await waitFor(() => expect(api.approve).toHaveBeenCalledWith('conn-1', ID, {}));
      },
    );

    it('never says a revert that carries persist runs CONFIG REWRITE', async () => {
      showOnly(
        view({
          revertOf: 'act:original',
          payload: { ...view().payload, persist: true } as ActionView['payload'],
        }),
      );
      renderPage();
      await screen.findByText('Set p to yes on every node');
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent('It will not write the config file.');
      expect(dialog).not.toHaveTextContent('CONFIG REWRITE');
    });
  });

  describe('history', () => {
    const done = view({
      state: 'succeeded',
      revertible: true,
      endedAt: Date.now(),
      message: 'Done and verified.',
      approvedBy: {
        source: 'ui',
        userId: 'u1',
        email: 'admin@example.com',
        via: 'session',
        tokenId: null,
      },
      result: {
        verified: true,
        warnings: ['Not written to the config file.'],
        nodes: [
          {
            nodeId: 'n1',
            address: '10.0.0.1:6379',
            status: 'done',
            message: null,
            before: 'no',
            after: 'yes',
            at: 1,
          },
        ],
      },
    });

    beforeEach(() => {
      api.inbox.mockImplementation((_id: string, params: { open: boolean }) =>
        Promise.resolve(params.open ? page([]) : page([actionItem(done)])),
      );
    });

    it('lists closed items with the node counts and expands a row', async () => {
      renderPage('/actions?tab=history');
      expect(await screen.findByText('1 done · 0 skipped · 0 failed')).toBeInTheDocument();
      expect(screen.getByText('admin@example.com')).toBeInTheDocument();
      fireEvent.click(screen.getByText('Set p to yes on every node'));
      const detail = await screen.findByTestId('history-detail');
      expect(detail).toHaveTextContent('Not written to the config file.');
      expect(detail).toHaveTextContent('Done and verified.');
    });

    it('shows Auto as who approved an action', async () => {
      api.inbox.mockImplementation((_id: string, params: { open: boolean }) =>
        Promise.resolve(
          params.open
            ? page([])
            : page([
                actionItem({
                  ...done,
                  startedBy: 'auto',
                  approvedBy: {
                    source: 'system',
                    userId: 'system:actions',
                    email: 'actions',
                    via: 'system',
                    tokenId: null,
                  },
                }),
              ]),
        ),
      );
      renderPage('/actions?tab=history');
      expect(await screen.findByText('Approved by Auto')).toBeInTheDocument();
      expect(screen.queryByText('actions')).toBeNull();
    });

    it('filters by kind', async () => {
      renderPage('/actions?tab=history');
      await screen.findByText('Set p to yes on every node');
      fireEvent.change(screen.getByLabelText('Filter by kind'), {
        target: { value: 'config_set' },
      });
      await waitFor(() =>
        expect(api.inbox).toHaveBeenCalledWith(
          'conn-1',
          expect.objectContaining({ open: false, kinds: ['config_set'] }),
          expect.anything(),
        ),
      );
    });

    it('reverts after confirming what will be set back', async () => {
      renderPage('/actions?tab=history');
      fireEvent.click(await screen.findByRole('button', { name: 'Revert' }));
      expect(await screen.findByTestId('revert-list')).toHaveTextContent('10.0.0.1:6379: yes → no');
      const dialog = screen.getByRole('dialog');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Revert' }));
      await waitFor(() => expect(api.revert).toHaveBeenCalledWith('conn-1', ID));
    });

    it('lists a node that may have been changed in the revert dialog', async () => {
      const unsure = view({
        ...done,
        state: 'failed',
        revertible: true,
        result: {
          verified: false,
          warnings: [],
          nodes: [
            {
              nodeId: 'n1',
              address: '10.0.0.1:6379',
              status: 'maybe_sent',
              message: 'CONFIG SET did not answer',
              before: 'no',
              after: null,
              at: 1,
            },
          ],
        },
      });
      api.inbox.mockImplementation((_id: string, params: { open: boolean }) =>
        Promise.resolve(page(params.open ? [] : [actionItem(unsure)])),
      );
      renderPage('/actions?tab=history');
      fireEvent.click(await screen.findByRole('button', { name: 'Revert' }));
      expect(await screen.findByTestId('revert-list')).toHaveTextContent(
        '10.0.0.1:6379: back to no, if it was changed',
      );
    });

    it('offers to stop proposing a drift fix once it was reverted', async () => {
      const reverted = view({
        ...done,
        revertible: false,
        revertedBy: 'act:revert',
        ignoreKey: 'loglevel',
      });
      api.inbox.mockImplementation((_id: string, params: { open: boolean }) =>
        Promise.resolve(page(params.open ? [] : [actionItem(reverted)])),
      );
      renderPage('/actions?tab=history');
      fireEvent.click(await screen.findByRole('button', { name: 'Stop proposing this' }));
      await waitFor(() => expect(api.ignore).toHaveBeenCalledWith('conn-1', ID));
    });

    it('does not offer it again once the parameter is not proposed', async () => {
      const reverted = view({ ...done, revertedBy: 'act:revert', ignoreKey: 'loglevel' });
      api.inbox.mockImplementation((_id: string, params: { open: boolean }) =>
        Promise.resolve(page(params.open ? [] : [actionItem(reverted)])),
      );
      api.ignores.mockResolvedValue([
        {
          connectionId: 'conn-1',
          kind: 'config_set',
          key: 'loglevel',
          createdAt: 1,
          createdBy: 'u1',
          label: 'loglevel',
        },
      ]);
      renderPage('/actions?tab=history');
      await screen.findByText('Set p to yes on every node');
      await waitFor(() => expect(api.ignores).toHaveBeenCalled());
      expect(screen.queryByRole('button', { name: 'Stop proposing this' })).toBeNull();
    });

    it('says what reverting an extraConfig patch runs', async () => {
      const reverted = {
        ...done,
        kind: 'operator_config' as const,
        payload: { ...operatorPayload, value: '256', reconciledBy: 'Flux' },
      };
      api.inbox.mockImplementation((_id: string, params: { open: boolean }) =>
        Promise.resolve(page(params.open ? [] : [actionItem(reverted)])),
      );
      renderPage('/actions?tab=history');
      fireEvent.click(await screen.findByRole('button', { name: 'Revert' }));
      const text = await screen.findByTestId('revert-operator');
      expect(screen.queryByTestId('revert-list')).toBeNull();
      expect(text).toHaveTextContent('so slowlog-max-len 128 is set');
      expect(text).toHaveTextContent("set to the operator's expected value");
      expect(text).toHaveTextContent('every node: 3 nodes');
      expect(text).toHaveTextContent('Restarts pods');
      expect(text).toHaveTextContent('Flux manages this resource and may put the patch back');
      expect(text).toHaveTextContent(
        'It runs only while spec.extraConfig is still exactly what the patch left',
      );
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Revert' }));
      await waitFor(() => expect(api.revert).toHaveBeenCalledWith('conn-1', ID));
    });

    it('sets an extraConfig line back to the value it had before', async () => {
      const reverted = {
        ...done,
        kind: 'operator_config' as const,
        payload: { ...operatorPayload, value: '256', previous: '64' },
      };
      api.inbox.mockImplementation((_id: string, params: { open: boolean }) =>
        Promise.resolve(page(params.open ? [] : [actionItem(reverted)])),
      );
      renderPage('/actions?tab=history');
      fireEvent.click(await screen.findByRole('button', { name: 'Revert' }));
      const text = await screen.findByTestId('revert-operator');
      expect(text).toHaveTextContent('so slowlog-max-len 64 is set');
      expect(text).toHaveTextContent('the value the line had before');
      expect(text).not.toHaveTextContent('manages this resource');
    });

    it('says reverting a node set back puts the drifted value back on that node', async () => {
      const reverted = {
        ...done,
        kind: 'operator_config' as const,
        payload: {
          ...operatorPayload,
          mode: 'revert_node' as const,
          value: '128',
          candidates: [],
          drift: [operatorPayload.drift[0]],
          nodes: [operatorPayload.nodes[0]],
        },
        result: {
          verified: true,
          warnings: [],
          nodes: [
            {
              nodeId: 'n1',
              address: '10.0.0.1:6379',
              status: 'done' as const,
              message: null,
              before: '256',
              after: '128',
              at: 1,
            },
          ],
        },
      };
      api.inbox.mockImplementation((_id: string, params: { open: boolean }) =>
        Promise.resolve(page(params.open ? [] : [actionItem(reverted)])),
      );
      renderPage('/actions?tab=history');
      fireEvent.click(await screen.findByRole('button', { name: 'Revert' }));
      const text = await screen.findByTestId('revert-operator');
      expect(text).toHaveTextContent(
        'Sets slowlog-max-len back to 256 on vk-1 (10.0.0.1:6379) only',
      );
      expect(text).toHaveTextContent('The operator will report the drift again.');
    });

    it('opens the tab of a deep-linked action', async () => {
      api.get.mockResolvedValue(done);
      renderPage(`/actions?id=${encodeURIComponent(ID)}`);
      expect(await screen.findByTestId('history-detail')).toHaveTextContent('Done and verified.');
    });
  });

  it('says the page needs a licence instead of loading forever', async () => {
    access.licensed = false;
    renderPage();
    expect(
      await screen.findByText('Actions need a Pro licence (the Anomaly Detection feature).'),
    ).toBeInTheDocument();
    expect(api.inbox).not.toHaveBeenCalled();
  });

  describe('settings', () => {
    it('shows each kind with its mode, support issues, and slot moves read-only', async () => {
      api.kinds.mockResolvedValue([
        kind({
          kind: 'slot_move',
          label: 'Slot move',
          backedBy: 'placement',
          mode: 'recommend',
          settingsLink: '/cluster',
        }),
        kind({
          mode: 'recommend',
          effectiveMode: 'recommend',
          selectableModes: ['observe', 'recommend'],
          support: {
            issues: [
              {
                reason: 'flag_off',
                detail: 'Set BETTERDB_CONFIG_ACTIONS=true to let BetterDB change config.',
              },
            ],
            maxMode: 'recommend',
          },
        }),
      ]);
      renderPage('/actions?tab=settings');
      expect(
        await screen.findByText('Set BETTERDB_CONFIG_ACTIONS=true to let BetterDB change config.'),
      ).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Change on the Cluster page' })).toHaveAttribute(
        'href',
        '/cluster',
      );
      const select = screen.getByLabelText('Mode for Apply a recommended config change');
      expect(within(select).queryByRole('option', { name: 'Approve' })).toBeNull();
      fireEvent.change(select, { target: { value: 'observe' } });
      await waitFor(() =>
        expect(api.setMode).toHaveBeenCalledWith('conn-1', 'config_set', 'observe', undefined),
      );
    });

    it('lists what is not proposed on the cluster and proposes it again on Remove', async () => {
      api.ignores.mockResolvedValue([
        {
          connectionId: 'conn-1',
          kind: 'config_set',
          key: 'commandlog-slow-execution-max-len',
          createdAt: 1,
          createdBy: 'u1',
          label: 'commandlog-slow-execution-max-len (slowlog-max-len)',
        },
      ]);
      renderPage('/actions?tab=settings');
      const list = await screen.findByTestId('ignores-config_set');
      expect(list).toHaveTextContent('Not proposed on this cluster');
      expect(list).toHaveTextContent('commandlog-slow-execution-max-len (slowlog-max-len)');
      fireEvent.click(within(list).getByRole('button', { name: /again/ }));
      await waitFor(() =>
        expect(api.removeIgnore).toHaveBeenCalledWith(
          'conn-1',
          'config_set',
          'commandlog-slow-execution-max-len',
        ),
      );
    });

    it('says when the list of what is not proposed could not be loaded, and retries', async () => {
      api.ignores.mockRejectedValueOnce(new Error('storage down'));
      renderPage('/actions?tab=settings');
      const failed = await screen.findByTestId('ignores-config_set-error');
      expect(failed).toHaveTextContent('storage down');
      api.ignores.mockResolvedValue([
        {
          connectionId: 'conn-1',
          kind: 'config_set',
          key: 'loglevel',
          createdAt: 1,
          createdBy: 'u1',
          label: 'loglevel',
        },
      ]);
      fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }));
      expect(await screen.findByTestId('ignores-config_set')).toHaveTextContent('loglevel');
    });

    it('asks for the connection name before turning on Auto, and sends it', async () => {
      api.kinds.mockResolvedValue([
        kind({
          selectableModes: ['observe', 'recommend', 'approve', 'auto'],
          support: { issues: [], maxMode: 'auto' },
        }),
      ]);
      renderPage('/actions?tab=settings');
      const select = await screen.findByLabelText('Mode for Apply a recommended config change');
      fireEvent.change(select, { target: { value: 'auto' } });
      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent('CONFIG SET of the value the rest of the cluster agrees on');
      expect(dialog).toHaveTextContent('Turn on Auto: Apply a recommended config change');
      expect(dialog).toHaveTextContent('at most 6 in an hour');
      expect(dialog).toHaveTextContent('Auto starts it once the limit allows');
      expect(dialog).toHaveTextContent('held back for 7 days');
      expect(dialog).toHaveTextContent('includes the rejected nodes again');
      expect(dialog).toHaveTextContent('Stop proposing this');
      expect(dialog).toHaveTextContent('set it back to Approve');
      expect(dialog).toHaveTextContent('Auto is tied to 10.0.0.1:6379');
      const confirm = within(dialog).getByRole('button', { name: 'Turn on Auto' });
      expect(confirm).toBeDisabled();
      const input = within(dialog).getByLabelText('Type prod to confirm');
      for (const nearMiss of ['Prod', 'prod ', 'pro']) {
        fireEvent.change(input, { target: { value: nearMiss } });
        expect(confirm).toBeDisabled();
      }
      fireEvent.change(input, { target: { value: 'prod' } });
      fireEvent.click(confirm);
      await waitFor(() =>
        expect(api.setMode).toHaveBeenCalledWith('conn-1', 'config_set', 'auto', {
          name: 'prod',
          address: '10.0.0.1:6379',
        }),
      );
    });

    it('sends the address the dialog showed, even when the connection is pointed elsewhere meanwhile', async () => {
      const auto = {
        selectableModes: [
          'observe',
          'recommend',
          'approve',
          'auto',
        ] as ActionKindStatus['selectableModes'],
        support: { issues: [], maxMode: 'auto' as const },
      };
      api.kinds.mockResolvedValue([kind(auto)]);
      const { client } = renderPage('/actions?tab=settings');
      fireEvent.change(await screen.findByLabelText('Mode for Apply a recommended config change'), {
        target: { value: 'auto' },
      });
      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent('Auto is tied to 10.0.0.1:6379');
      api.kinds.mockResolvedValue([kind({ ...auto, connectionAddress: '10.0.0.9:6379' })]);
      await act(() => client.refetchQueries());
      expect(api.kinds).toHaveBeenCalledTimes(2);
      const after = await screen.findByRole('dialog');
      expect(after).toHaveTextContent('Auto is tied to 10.0.0.1:6379');
      fireEvent.change(within(after).getByLabelText('Type prod to confirm'), {
        target: { value: 'prod' },
      });
      fireEvent.click(within(after).getByRole('button', { name: 'Turn on Auto' }));
      await waitFor(() =>
        expect(api.setMode).toHaveBeenCalledWith('conn-1', 'config_set', 'auto', {
          name: 'prod',
          address: '10.0.0.1:6379',
        }),
      );
    });

    it('shows why Auto was refused in the kind row', async () => {
      api.kinds.mockResolvedValue([
        kind({
          selectableModes: ['observe', 'recommend', 'approve', 'auto'],
          support: { issues: [], maxMode: 'auto' },
        }),
      ]);
      api.setMode.mockRejectedValueOnce(
        new ApiError('Bad Request', 400, {
          message:
            'This connection now points at 10.0.0.9:6379, not 10.0.0.1:6379. Turn on Auto again to confirm the new address.',
        }),
      );
      renderPage('/actions?tab=settings');
      fireEvent.change(await screen.findByLabelText('Mode for Apply a recommended config change'), {
        target: { value: 'auto' },
      });
      const dialog = await screen.findByRole('dialog');
      fireEvent.change(within(dialog).getByLabelText('Type prod to confirm'), {
        target: { value: 'prod' },
      });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Turn on Auto' }));
      expect(
        await within(screen.getByTestId('kind-config_set')).findByText(
          /now points at 10.0.0.9:6379/,
        ),
      ).toBeInTheDocument();
    });

    it('does not turn on Auto when the dialog is closed', async () => {
      api.kinds.mockResolvedValue([
        kind({
          selectableModes: ['observe', 'recommend', 'approve', 'auto'],
          support: { issues: [], maxMode: 'auto' },
        }),
      ]);
      renderPage('/actions?tab=settings');
      fireEvent.change(await screen.findByLabelText('Mode for Apply a recommended config change'), {
        target: { value: 'auto' },
      });
      fireEvent.click(await screen.findByRole('button', { name: 'Keep it off' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(api.setMode).not.toHaveBeenCalled();
      expect(screen.getByLabelText('Mode for Apply a recommended config change')).toHaveValue(
        'approve',
      );
    });

    it('says who turned on Auto, and for which address', async () => {
      api.kinds.mockResolvedValue([
        kind({
          mode: 'auto',
          effectiveMode: 'auto',
          autoOptIn: {
            userId: 'u1',
            email: 'admin@example.com',
            at: 1,
            host: '10.0.0.1',
            port: 6379,
          },
        }),
      ]);
      renderPage('/actions?tab=settings');
      expect(await screen.findByText(/Auto turned on by admin@example.com/)).toHaveTextContent(
        '10.0.0.1:6379',
      );
      expect(screen.queryByRole('button', { name: /Turn on Auto again/ })).toBeNull();
    });

    it('says when the breaker set Auto back to Approve, and that Auto can be chosen again', async () => {
      api.kinds.mockResolvedValue([
        kind({
          selectableModes: ['observe', 'recommend', 'approve', 'auto'],
          support: { issues: [], maxMode: 'auto' },
          autoDrop: {
            reason: 'circuit_breaker',
            detail: '2 actions Auto started ended Failed, Blocked or maybe sent within 24 hours.',
            at: 1,
          },
        }),
      ]);
      renderPage('/actions?tab=settings');
      const notice = await screen.findByTestId('auto-drop-config_set');
      expect(notice).toHaveTextContent('Auto was set back to Approve');
      expect(notice).toHaveTextContent('ended Failed');
      expect(notice).toHaveTextContent('Choose Auto again');
    });

    it('does not say to choose Auto again when it cannot be chosen', async () => {
      const dropped = {
        autoDrop: {
          reason: 'circuit_breaker' as const,
          detail: '2 actions Auto started ended Failed.',
          at: 1,
        },
      };
      // The install flag went off after the drop: Auto is no longer offered.
      api.kinds.mockResolvedValue([kind(dropped)]);
      const { unmount } = renderPage('/actions?tab=settings');
      expect(await screen.findByTestId('auto-drop-config_set')).not.toHaveTextContent(
        'Choose Auto again',
      );
      unmount();
      // A member cannot choose it either.
      access.canMutate = false;
      api.kinds.mockResolvedValue([
        kind({
          ...dropped,
          selectableModes: ['observe', 'recommend', 'approve', 'auto'],
          support: { issues: [], maxMode: 'auto' },
        }),
      ]);
      renderPage('/actions?tab=settings');
      expect(await screen.findByTestId('auto-drop-config_set')).not.toHaveTextContent(
        'Choose Auto again',
      );
    });

    it('offers to turn Auto on again once the connection points elsewhere', async () => {
      api.kinds.mockResolvedValue([
        kind({
          mode: 'auto',
          effectiveMode: 'approve',
          autoOptIn: { userId: 'u1', email: null, at: 1, host: '10.0.0.1', port: 6379 },
          connectionAddress: '10.0.0.9:6379',
          support: {
            issues: [{ reason: 'host_changed', detail: 'Auto was turned on for 10.0.0.1:6379.' }],
            maxMode: 'approve',
          },
        }),
      ]);
      renderPage('/actions?tab=settings');
      fireEvent.click(
        await screen.findByRole('button', {
          name: 'Turn on Auto again for Apply a recommended config change',
        }),
      );
      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent('Turn on Auto again: Apply a recommended config change');
      expect(dialog).toHaveTextContent('Auto is tied to 10.0.0.9:6379');
      expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
      fireEvent.change(within(dialog).getByLabelText('Type prod to confirm'), {
        target: { value: 'prod' },
      });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Turn on Auto' }));
      await waitFor(() =>
        expect(api.setMode).toHaveBeenCalledWith('conn-1', 'config_set', 'auto', {
          name: 'prod',
          address: '10.0.0.9:6379',
        }),
      );
    });

    it('offers to turn Auto on again when it is stored without an opt-in', async () => {
      api.kinds.mockResolvedValue([kind({ mode: 'auto', effectiveMode: 'approve' })]);
      renderPage('/actions?tab=settings');
      expect(
        await screen.findByRole('button', {
          name: 'Turn on Auto again for Apply a recommended config change',
        }),
      ).toBeInTheDocument();
    });

    it('offers no renewal to a member or on the slot move row', async () => {
      const elsewhere = {
        mode: 'auto' as const,
        effectiveMode: 'approve' as const,
        autoOptIn: null,
        support: {
          issues: [{ reason: 'host_changed' as const, detail: 'Pointed elsewhere.' }],
          maxMode: 'approve' as const,
        },
      };
      api.kinds.mockResolvedValue([
        kind({
          ...elsewhere,
          kind: 'slot_move',
          label: 'Slot move',
          backedBy: 'placement',
          settingsLink: '/cluster',
        }),
      ]);
      const { unmount } = renderPage('/actions?tab=settings');
      expect(await screen.findByText('Pointed elsewhere.')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Turn on Auto again/ })).toBeNull();
      unmount();
      access.canMutate = false;
      api.kinds.mockResolvedValue([kind(elsewhere)]);
      renderPage('/actions?tab=settings');
      expect(await screen.findByText('Pointed elsewhere.')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Turn on Auto again/ })).toBeNull();
    });

    it('does not offer it again while the install keeps Auto off', async () => {
      api.kinds.mockResolvedValue([
        kind({
          mode: 'auto',
          effectiveMode: 'approve',
          autoOptIn: { userId: 'u1', email: null, at: 1, host: '10.0.0.1', port: 6379 },
          support: {
            issues: [
              { reason: 'auto_flag_off', detail: 'Auto for actions is off on this install.' },
            ],
            maxMode: 'approve',
          },
        }),
      ]);
      renderPage('/actions?tab=settings');
      expect(
        await screen.findByText('Auto for actions is off on this install.'),
      ).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Turn on Auto again/ })).toBeNull();
    });

    it('does not let a member change modes', async () => {
      access.canMutate = false;
      renderPage('/actions?tab=settings');
      expect(
        await screen.findByLabelText('Mode for Apply a recommended config change'),
      ).toBeDisabled();
    });
  });
});
