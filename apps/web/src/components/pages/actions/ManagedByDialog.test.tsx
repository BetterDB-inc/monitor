import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../../../api/client', () => ({ fetchApi: vi.fn() }));

const mockUseConnection = vi.fn();
vi.mock('../../../hooks/useConnection', () => ({ useConnection: () => mockUseConnection() }));

import { fetchApi } from '../../../api/client';
import { ManagedByDialog, ManagedBySetting } from './ManagedByDialog';

const fetchApiMock = vi.mocked(fetchApi);

const managedBy = {
  kind: 'hyperspike' as const,
  namespace: 'valkey',
  name: 'cache',
  refreshSeconds: 60,
};

function renderDialog(overrides: Partial<Parameters<typeof ManagedByDialog>[0]> = {}) {
  const props = {
    open: true,
    onOpenChange: vi.fn(),
    connectionId: 'conn-1',
    managedBy: undefined,
    onSaved: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  render(<ManagedByDialog {...props} />);
  return props;
}

function sentBody(): unknown {
  const [, init] = fetchApiMock.mock.calls[0];
  return JSON.parse((init as RequestInit).body as string);
}

describe('ManagedByDialog', () => {
  beforeEach(() => {
    fetchApiMock.mockReset();
    fetchApiMock.mockResolvedValue({ success: true });
  });

  it('starts from the stored setting', () => {
    renderDialog({ managedBy });

    expect(screen.getByLabelText('Operator')).toHaveValue('hyperspike');
    expect(screen.getByLabelText('Namespace')).toHaveValue('valkey');
    expect(screen.getByLabelText('Valkey resource name')).toHaveValue('cache');
    expect(screen.getByLabelText(/Drift check interval/)).toHaveValue(60);
  });

  it('saves a hyperspike resource, then reports it and closes', async () => {
    const props = renderDialog();
    fireEvent.change(screen.getByLabelText('Operator'), { target: { value: 'hyperspike' } });
    fireEvent.change(screen.getByLabelText('Namespace'), { target: { value: 'valkey' } });
    fireEvent.change(screen.getByLabelText('Valkey resource name'), { target: { value: 'cache' } });

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(props.onOpenChange).toHaveBeenCalledWith(false));
    expect(fetchApiMock).toHaveBeenCalledWith(
      '/connections/conn-1/managed-by',
      expect.objectContaining({ method: 'PATCH' }),
    );
    expect(sentBody()).toEqual({
      managedBy: { kind: 'hyperspike', namespace: 'valkey', name: 'cache' },
    });
    expect(props.onSaved).toHaveBeenCalledTimes(1);
  });

  it('sends null from the Not managed button', async () => {
    const props = renderDialog({ managedBy });

    fireEvent.click(screen.getByRole('button', { name: 'Not managed' }));

    await waitFor(() => expect(props.onOpenChange).toHaveBeenCalledWith(false));
    expect(sentBody()).toEqual({ managedBy: null });
  });

  it('offers no Not managed button when nothing is set', () => {
    renderDialog();

    expect(screen.queryByRole('button', { name: 'Not managed' })).not.toBeInTheDocument();
  });

  it('sends null when the operator is set to None', async () => {
    renderDialog({ managedBy });
    fireEvent.change(screen.getByLabelText('Operator'), { target: { value: 'none' } });

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(fetchApiMock).toHaveBeenCalled());
    expect(sentBody()).toEqual({ managedBy: null });
  });

  it.each([
    ['Namespace', 'Bad_NS', 'managedBy.namespace must be a Kubernetes namespace name'],
    ['Valkey resource name', '../x', 'managedBy.name must be a Kubernetes object name'],
    [
      /Drift check interval/,
      '1.5',
      'managedBy.refreshSeconds must be a whole number from 1 to 86400',
    ],
  ])('shows why %s %p is rejected and sends nothing', (label, value, message) => {
    const props = renderDialog({ managedBy });
    fireEvent.change(screen.getByLabelText(label), { target: { value } });

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(screen.getByRole('alert')).toHaveTextContent(message);
    expect(fetchApiMock).not.toHaveBeenCalled();
    expect(props.onOpenChange).not.toHaveBeenCalled();
  });

  it('shows a server rejection and stays open', async () => {
    fetchApiMock.mockRejectedValueOnce(new Error("Connection 'conn-1' not found."));
    const props = renderDialog({ managedBy });

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByRole('alert')).toHaveTextContent("Connection 'conn-1' not found.");
    expect(props.onSaved).not.toHaveBeenCalled();
    expect(props.onOpenChange).not.toHaveBeenCalled();
  });
});

function renderSetting() {
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, 'invalidateQueries');
  render(
    <QueryClientProvider client={client}>
      <ManagedBySetting connectionId="conn-1" />
    </QueryClientProvider>,
  );
  return { invalidate };
}

describe('ManagedBySetting', () => {
  it.each([
    [managedBy, 'Managed by hyperspike: valkey/cache'],
    [undefined, 'Not managed by an operator'],
  ])('shows %p as %p', (value, text) => {
    mockUseConnection.mockReturnValue({
      connections: [{ id: 'conn-1', managedBy: value }],
      refreshConnections: vi.fn(),
    });

    renderSetting();

    expect(screen.getByTestId('managed-by-setting')).toHaveTextContent(text);
  });

  it('opens the dialog', () => {
    mockUseConnection.mockReturnValue({
      connections: [{ id: 'conn-1', managedBy }],
      refreshConnections: vi.fn(),
    });
    renderSetting();

    fireEvent.click(screen.getByRole('button', { name: 'Change' }));

    expect(screen.getByLabelText('Namespace')).toHaveValue('valkey');
  });

  it('reads the kinds and the drift panel again once saved', async () => {
    fetchApiMock.mockReset();
    fetchApiMock.mockResolvedValue({ success: true });
    const refreshConnections = vi.fn().mockResolvedValue(undefined);
    mockUseConnection.mockReturnValue({
      connections: [{ id: 'conn-1', managedBy }],
      refreshConnections,
    });
    const { invalidate } = renderSetting();
    fireEvent.click(screen.getByRole('button', { name: 'Change' }));

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ['operator-drift', 'conn-1'] }),
    );
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['action-kinds', 'conn-1'] });
    expect(refreshConnections).toHaveBeenCalledTimes(1);
  });
});
