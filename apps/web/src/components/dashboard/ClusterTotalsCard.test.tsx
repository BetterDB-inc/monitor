import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ClusterTotalsCard } from './ClusterTotalsCard';
import type { NodeStats } from '../../types/cluster';
import type { ClusterNode } from '../../types/metrics';

const node = (id: string, flags: string[]): ClusterNode =>
  ({ id, address: `${id}.example.com:6379@16379`, flags, master: '-', slots: [] }) as unknown as ClusterNode;

const stat = (nodeId: string, role: 'master' | 'replica', opsPerSec: number): NodeStats => ({
  nodeId,
  nodeAddress: `${nodeId}.example.com:6379`,
  role,
  memoryUsed: 1024 * 1024 * 100,
  memoryPeak: 0,
  memoryFragmentationRatio: 1,
  opsPerSec,
  connectedClients: 5,
  blockedClients: 0,
  inputKbps: 0,
  outputKbps: 0,
});

const nodes = [
  node('p1', ['master']),
  node('p2', ['master']),
  node('r1', ['myself', 'slave']),
  node('r2', ['slave']),
];

const show = (nodeStats: NodeStats[] | null, loading = false) =>
  render(
    <MemoryRouter>
      <ClusterTotalsCard nodes={nodes} nodeStats={nodeStats} loading={loading} />
    </MemoryRouter>,
  );

describe('ClusterTotalsCard', () => {
  it('sums throughput and memory over the primaries and clients over every node', () => {
    show([
      stat('p1', 'master', 140),
      stat('p2', 'master', 150),
      stat('r1', 'replica', 11),
      stat('r2', 'replica', 9),
    ]);

    expect(screen.getByText(/2 primaries,/)).toBeTruthy();
    expect(screen.getByText('290')).toBeTruthy();
    expect(screen.getByText('200.00 MB')).toBeTruthy();
    expect(screen.getByText('20')).toBeTruthy();
    expect(screen.queryByText(/could not be read/)).toBeNull();
  });

  it('names the node the rest of the dashboard describes, and its role', () => {
    show([stat('p1', 'master', 140)]);

    const note = screen.getByText(/describe one node/);
    expect(note.textContent).toContain('r1.example.com:6379');
    expect(note.textContent).toContain('a replica');
    expect(note.textContent).not.toContain('@16379');
  });

  it('says so when some nodes could not be read', () => {
    show([stat('p1', 'master', 140), stat('p2', 'master', 150)]);

    expect(screen.getByText('From 2 of 4 nodes: the others could not be read.')).toBeTruthy();
  });

  it('says the nodes are being read only until the first answer', () => {
    show(null, true);

    expect(screen.getByText('Reading the nodes…')).toBeTruthy();
    expect(screen.queryByText(/could be read/)).toBeNull();
  });

  it.each([
    ['an empty answer', [] as NodeStats[]],
    ['a failed request', null],
  ])('says no node could be read after %s', (_label, nodeStats) => {
    show(nodeStats);

    expect(screen.getByText(/None of the 4 nodes could be read/)).toBeTruthy();
    expect(screen.queryByText('Reading the nodes…')).toBeNull();
  });

  it('shows nothing outside a cluster', () => {
    const { container } = render(
      <MemoryRouter>
        <ClusterTotalsCard nodes={[]} nodeStats={[]} />
      </MemoryRouter>,
    );

    expect(container.firstChild).toBeNull();
  });
});
