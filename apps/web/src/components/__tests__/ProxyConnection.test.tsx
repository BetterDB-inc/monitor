import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ConnectionTypeBadge } from '../connection-selector/ConnectionTypeBadge';
import { CpuChart } from '../dashboard/CpuChart';
import type { Connection } from '../../hooks/useConnection';

const connection = (isProxy?: boolean): Connection => ({
  id: 'c1',
  name: 'Proxy',
  host: '127.0.0.1',
  port: 7777,
  isConnected: true,
  capabilities: { dbType: 'valkey', version: '9.1.0', isProxy },
});

describe('a connection through valkey-proxy', () => {
  it('gets a Proxy badge', () => {
    render(<ConnectionTypeBadge connection={connection(true)} />);
    expect(screen.getByText('Proxy')).toBeTruthy();
  });

  it('gets no badge when it is a server', () => {
    const { container } = render(<ConnectionTypeBadge connection={connection(false)} />);
    expect(container.textContent).toBe('');
  });

  it('says why CPU is missing instead of drawing an empty chart', () => {
    render(<CpuChart data={[]} unavailable="valkey-proxy doesn't report the cluster's CPU." />);
    expect(screen.getByText("valkey-proxy doesn't report the cluster's CPU.")).toBeTruthy();
  });
});
