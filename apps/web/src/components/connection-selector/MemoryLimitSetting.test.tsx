import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryLimitSetting } from './MemoryLimitSetting';
import { memoryLimitBytesOf, memoryLimitText } from './memoryLimitCopy';
import type { Connection } from '../../hooks/useConnection';

const MIB = 1024 * 1024;

const connection = (over: Partial<Connection> = {}): Connection => ({
  id: 'conn-1',
  name: 'cache',
  host: '10.0.0.1',
  port: 6379,
  isConnected: true,
  ...over,
});

describe('memoryLimitText', () => {
  it('shows MiB below 1 GiB and GiB from there', () => {
    expect(memoryLimitText(768 * MIB)).toBe('768 MiB');
    expect(memoryLimitText(1024 * MIB)).toBe('1 GiB');
    expect(memoryLimitText(1536 * MIB)).toBe('1.5 GiB');
  });
});

describe('memoryLimitBytesOf', () => {
  it('reads MiB as bytes', () => {
    expect(memoryLimitBytesOf('768')).toBe(805306368);
    expect(memoryLimitBytesOf(' 0.5 ')).toBe(524288);
  });

  it.each(['', ' ', '0', '-1', 'abc'])('takes %j as no limit', (input) => {
    expect(memoryLimitBytesOf(input)).toBeNull();
  });
});

describe('MemoryLimitSetting', () => {
  it('shows that no limit is set', () => {
    render(<MemoryLimitSetting connection={connection()} onSave={vi.fn()} />);

    expect(screen.getByTestId('memory-limit-conn-1')).toHaveTextContent('Memory limit: not set');
    expect(screen.getByRole('button', { name: 'Set' })).toBeInTheDocument();
  });

  it("shows the connection's own limit", () => {
    render(
      <MemoryLimitSetting
        connection={connection({ memoryLimitBytes: 768 * MIB })}
        onSave={vi.fn()}
      />,
    );

    expect(screen.getByTestId('memory-limit-conn-1')).toHaveTextContent('Memory limit: 768 MiB');
  });

  it("shows a member its seed's limit, and its own once it has one", () => {
    const seed = connection({ id: 'seed', name: 'prod', memoryLimitBytes: 1024 * MIB });
    const { rerender } = render(
      <MemoryLimitSetting connection={connection()} seed={seed} onSave={vi.fn()} />,
    );

    expect(screen.getByTestId('memory-limit-conn-1')).toHaveTextContent(
      'Memory limit: 1 GiB (from prod)',
    );

    rerender(
      <MemoryLimitSetting
        connection={connection({ memoryLimitBytes: 512 * MIB })}
        seed={seed}
        onSave={vi.fn()}
      />,
    );

    expect(screen.getByTestId('memory-limit-conn-1')).toHaveTextContent('Memory limit: 512 MiB');
  });

  it('saves a limit typed in MiB as bytes', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const conn = connection();
    render(<MemoryLimitSetting connection={conn} onSave={onSave} />);

    fireEvent.click(screen.getByRole('button', { name: 'Set' }));
    fireEvent.change(screen.getByLabelText('Memory limit in MiB'), { target: { value: '768' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(onSave).toHaveBeenCalledWith(conn, 805306368));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument(),
    );
  });

  it('does not save what is not a number above 0', () => {
    render(<MemoryLimitSetting connection={connection()} onSave={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Set' }));

    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Memory limit in MiB'), { target: { value: '0' } });
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('clears a limit that is set', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const conn = connection({ memoryLimitBytes: 768 * MIB });
    render(<MemoryLimitSetting connection={conn} onSave={onSave} />);

    fireEvent.click(screen.getByRole('button', { name: 'Change' }));
    expect(screen.getByLabelText('Memory limit in MiB')).toHaveValue(768);
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));

    await waitFor(() => expect(onSave).toHaveBeenCalledWith(conn, null));
  });

  it('offers no Clear when there is nothing of its own to clear', () => {
    const seed = connection({ id: 'seed', name: 'prod', memoryLimitBytes: 1024 * MIB });
    render(<MemoryLimitSetting connection={connection()} seed={seed} onSave={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Set' }));

    expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument();
  });

  it('stays open when saving fails', async () => {
    const onSave = vi.fn().mockRejectedValue(new Error('nope'));
    render(<MemoryLimitSetting connection={connection()} onSave={onSave} />);

    fireEvent.click(screen.getByRole('button', { name: 'Set' }));
    fireEvent.change(screen.getByLabelText('Memory limit in MiB'), { target: { value: '768' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
  });
});
