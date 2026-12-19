import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { OperatorConfigPayload, OperatorDriftView } from '@betterdb/shared';

const mockUseOperatorDrift = vi.fn();
vi.mock('../../../hooks/useActions', () => ({
  useOperatorDrift: () => mockUseOperatorDrift(),
}));

import { OperatorDriftPanel } from './OperatorDriftPanel';
import { OperatorConfigDetails } from './OperatorConfigDetails';

const REF = { kind: 'hyperspike' as const, namespace: 'drift', name: 'vk' };

function view(overrides: Partial<OperatorDriftView>): OperatorDriftView {
  return {
    status: 'ok',
    detail: '',
    managedBy: REF,
    operatorVersion: 'v0.5.4',
    generation: 2,
    conditions: [],
    entries: [],
    reconciledBy: null,
    readAt: Date.now(),
    ...overrides,
  };
}

function renderPanel(value: OperatorDriftView | undefined) {
  mockUseOperatorDrift.mockReturnValue({ data: value, error: null });
  return render(
    <MemoryRouter>
      <OperatorDriftPanel connectionId="c1" />
    </MemoryRouter>,
  );
}

const payload: OperatorConfigPayload = {
  operator: 'hyperspike',
  mode: 'add_to_cr',
  namespace: 'drift',
  name: 'vk',
  directive: 'slowlog-max-len',
  value: null,
  candidates: [
    { value: '256', extraConfigAfter: '', diff: '@@ -1,1 +1,2 @@\n hz 20\n+slowlog-max-len 256' },
    { value: '512', extraConfigAfter: '', diff: '@@ -1,1 +1,2 @@\n hz 20\n+slowlog-max-len 512' },
  ],
  expected: '128',
  drift: [
    { pod: 'vk-1', nodeId: 'n1', address: '10.0.0.1:6379', live: '256' },
    { pod: 'vk-2', nodeId: 'n2', address: '10.0.0.2:6379', live: '512' },
  ],
  nodes: ['1', '2', '3', '4', '5', '6'].map((n) => ({
    nodeId: `n${n}`,
    address: `10.0.0.${n}:6379`,
  })),
  applies: 'live',
  operatorVersion: 'v0.5.4',
  extraConfigBefore: 'hz 20\n',
  previous: null,
  reconciledBy: null,
  patchAnyway: false,
};

describe('OperatorDriftPanel', () => {
  beforeEach(() => mockUseOperatorDrift.mockReset());

  it('shows nothing on a connection no operator runs, so it looks as before', () => {
    const { container } = renderPanel(view({ status: 'not_managed', managedBy: null }));
    expect(container).toBeEmptyDOMElement();
  });

  it.each([
    ['forbidden', 'permission denied'],
    ['not_found', 'not found'],
    ['unreachable', 'unreachable'],
    ['no_drift_reporting', 'does not report drift'],
  ] as const)('shows %s as its own state, never as no drift', (status, title) => {
    renderPanel(view({ status, detail: 'why' }));
    expect(screen.getByRole('heading')).toHaveTextContent(title);
    expect(screen.queryByText(/reports no drift/)).toBeNull();
  });

  it('lists each entry, its node or unmapped, and why it is read only', () => {
    renderPanel(
      view({
        entries: [
          {
            pod: 'vk-1',
            directive: 'slowlog-max-len',
            expected: '128',
            live: '256',
            declared: false,
            nodeId: 'n1',
            address: '10.0.0.1:6379',
            readOnly: null,
            related: [{ actionId: 'act:own', title: 'Set it', link: '/actions?id=act%3Aown' }],
          },
          {
            pod: 'vk-9',
            directive: 'maxmemory',
            expected: '0',
            live: '1gb',
            declared: false,
            nodeId: null,
            address: null,
            readOnly: 'BetterDB does not change maxmemory.',
            related: [],
          },
        ],
      }),
    );
    expect(screen.getByText('unmapped')).toBeInTheDocument();
    expect(screen.getByText('BetterDB does not change maxmemory.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Also found by BetterDB/ })).toHaveAttribute(
      'href',
      '/actions?id=act%3Aown',
    );
  });
});

describe('OperatorConfigDetails', () => {
  it('says the value reaches every node and whether pods restart', () => {
    render(<OperatorConfigDetails payload={{ ...payload, value: '256' }} value="256" />);
    expect(screen.getByTestId('operator-config-applies')).toHaveTextContent('Applies live');
    expect(screen.getByText(/every node, not only the drifted ones: 6 nodes/)).toBeInTheDocument();
    expect(screen.getByTestId('operator-config-diff')).toHaveTextContent('+slowlog-max-len 256');
  });

  it('asks for a value when the drifted nodes differ and shows its diff', () => {
    const onValue = vi.fn();
    const { rerender } = render(
      <OperatorConfigDetails payload={payload} value={null} onValue={onValue} />,
    );
    expect(screen.getByText('Pick a value to see the change.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: /512/ }));
    expect(onValue).toHaveBeenCalledWith('512');
    rerender(<OperatorConfigDetails payload={payload} value="512" onValue={onValue} />);
    expect(screen.getByTestId('operator-config-diff')).toHaveTextContent('+slowlog-max-len 512');
  });

  it('says when BetterDB cannot tell whether pods restart', () => {
    render(<OperatorConfigDetails payload={{ ...payload, applies: 'may_restart' }} value="256" />);
    expect(screen.getByTestId('operator-config-applies')).toHaveTextContent('May restart pods');
  });

  it('defaults to the diff when GitOps manages the resource', () => {
    const onPatchAnyway = vi.fn();
    render(
      <OperatorConfigDetails
        payload={{ ...payload, reconciledBy: 'Argo CD' }}
        value="256"
        patchAnyway={false}
        onPatchAnyway={onPatchAnyway}
      />,
    );
    expect(screen.getByText(/Argo CD manages this resource/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy diff' })).toBeInTheDocument();
    const box = screen.getByRole('checkbox', { name: 'Patch the resource anyway' });
    expect(box).not.toBeChecked();
    fireEvent.click(box);
    expect(onPatchAnyway).toHaveBeenCalledWith(true);
  });

  it('names the one node a revert changes', () => {
    render(
      <OperatorConfigDetails
        payload={{ ...payload, mode: 'revert_node', value: '128', nodes: [payload.nodes[0]] }}
        value="128"
      />,
    );
    expect(screen.getByText(/Only vk-1 \(10.0.0.1:6379\) changes/)).toBeInTheDocument();
  });
});
