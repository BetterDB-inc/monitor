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
    expect(memoryLimitBytesOf(' 1.5 ')).toBe(1572864);
  });

  it('takes what the API takes: 1 MiB to 64 TiB', () => {
    expect(memoryLimitBytesOf('1')).toBe(MIB);
    expect(memoryLimitBytesOf('67108864')).toBe(64 * 1024 ** 4);
  });

  it.each(['', ' ', '0', '-1', 'abc', '0.5', '0.0000001', '67108865', '1e308', 'Infinity'])(
    'takes %j as no limit',
    (input) => {
      expect(memoryLimitBytesOf(input)).toBeNull();
    },
  );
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

  it.each([
    ['environment', 'Memory limit: 768 MiB, from DB_MEMORY_LIMIT_BYTES'],
    ['seed', 'Memory limit: 768 MiB, from the seed connection'],
    ['platform', 'Memory limit: 768 MiB, reported by the platform'],
  ] as const)(
    'shows a limit that applies from the %s, and offers to override it',
    (source, text) => {
      render(
        <MemoryLimitSetting
          connection={connection({ inheritedMemoryLimit: { bytes: 768 * MIB, source } })}
          onSave={vi.fn()}
        />,
      );

      expect(screen.getByTestId('memory-limit-conn-1')).toHaveTextContent(text);
      expect(screen.getByRole('button', { name: 'Override' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Set' })).not.toBeInTheDocument();
    },
  );

  it('shows the inherited limit again once its own is cleared', () => {
    const { rerender } = render(
      <MemoryLimitSetting
        connection={connection({ memoryLimitBytes: 512 * MIB })}
        onSave={vi.fn()}
      />,
    );
    expect(screen.getByTestId('memory-limit-conn-1')).toHaveTextContent('Memory limit: 512 MiB');

    rerender(
      <MemoryLimitSetting
        connection={connection({
          inheritedMemoryLimit: { bytes: 1024 * MIB, source: 'environment' },
        })}
        onSave={vi.fn()}
      />,
    );

    expect(screen.getByTestId('memory-limit-conn-1')).toHaveTextContent(
      'Memory limit: 1 GiB, from DB_MEMORY_LIMIT_BYTES',
    );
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

  it.each(['1e308', '0.0000001', '805306368'])(
    'does not save %s MiB, which is outside what the API takes',
    (typed) => {
      const onSave = vi.fn().mockResolvedValue(undefined);
      render(
        <MemoryLimitSetting
          connection={connection({ memoryLimitBytes: 768 * MIB })}
          onSave={onSave}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: 'Change' }));
      fireEvent.change(screen.getByLabelText('Memory limit in MiB'), { target: { value: typed } });

      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(onSave).not.toHaveBeenCalled();
    },
  );

  it('leaves a limit that was not edited as stored, to the byte', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <MemoryLimitSetting
        connection={connection({ memoryLimitBytes: 500000000 })}
        onSave={onSave}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Change' }));
    expect(screen.getByLabelText('Memory limit in MiB')).toHaveValue(476.8);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument(),
    );
    expect(onSave).not.toHaveBeenCalled();
  });

  it('saves a limit that was edited', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const conn = connection({ memoryLimitBytes: 500000000 });
    render(<MemoryLimitSetting connection={conn} onSave={onSave} />);

    fireEvent.click(screen.getByRole('button', { name: 'Change' }));
    fireEvent.change(screen.getByLabelText('Memory limit in MiB'), { target: { value: '512' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(onSave).toHaveBeenCalledWith(conn, 512 * MIB));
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
    const inheritedMemoryLimit = { bytes: 1024 * MIB, source: 'seed' as const };
    render(
      <MemoryLimitSetting connection={connection({ inheritedMemoryLimit })} onSave={vi.fn()} />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Override' }));

    expect(screen.getByLabelText('Memory limit in MiB')).toHaveValue(null);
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

  it('sends nothing for an untouched field after the limit changed elsewhere', () => {
    const onSave = vi.fn();
    const { rerender } = render(
      <MemoryLimitSetting
        connection={connection({ memoryLimitBytes: 500_000_000 })}
        onSave={onSave}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Change' }));
    rerender(
      <MemoryLimitSetting
        connection={connection({ memoryLimitBytes: 512 * MIB })}
        onSave={onSave}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByTestId('memory-limit-conn-1')).toHaveTextContent('512 MiB');
  });

  it('takes no typing while it saves', async () => {
    let finish: () => void = () => undefined;
    const onSave = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    render(<MemoryLimitSetting connection={connection()} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: 'Set' }));
    const field = screen.getByLabelText('Memory limit in MiB');
    fireEvent.change(field, { target: { value: '768' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(field).toBeDisabled();

    finish();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Set' })).toBeInTheDocument());
  });
});
