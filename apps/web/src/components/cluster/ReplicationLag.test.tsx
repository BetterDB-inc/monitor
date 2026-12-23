import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ReplicationLag } from './ReplicationLag';
import type { NodeStats } from '../../types/cluster';
import type { ClusterNode } from '../../types/metrics';

const node = (id: string, flags: string, master = '-'): ClusterNode =>
  ({
    id,
    address: `${id}.usw2.cache.amazonaws.com:6379`,
    flags: flags.split(','),
    master,
    linkState: 'connected',
    slots: [],
  }) as unknown as ClusterNode;

const stats = (nodeId: string, extra: Partial<NodeStats> = {}): NodeStats => ({
  nodeId,
  nodeAddress: `${nodeId}.usw2.cache.amazonaws.com:6379`,
  role: 'master',
  memoryUsed: 0,
  memoryPeak: 0,
  memoryFragmentationRatio: 1,
  opsPerSec: 0,
  connectedClients: 0,
  blockedClients: 0,
  inputKbps: 0,
  outputKbps: 0,
  replicationOffset: 100,
  ...extra,
});

const nodes = [node('primary-1', 'master'), node('replica-1', 'slave', 'primary-1')];
const upstream = {
  address: 'primary-1.use1.cache.amazonaws.com:6379',
  linkStatus: 'up',
  lastIoSecondsAgo: 1,
};

describe('ReplicationLag', () => {
  it('shows an ordinary cluster without the read-only notice', () => {
    render(
      <ReplicationLag
        nodes={nodes}
        nodeStats={[
          stats('primary-1'),
          stats('replica-1', { role: 'replica', masterLinkStatus: 'up' }),
        ]}
      />,
    );

    expect(screen.queryByText(/read-only copy/)).toBeNull();
    expect(screen.getByText('primary')).toBeTruthy();
  });

  it('names the upstream of a primary that follows another cluster, and the gap to it', () => {
    render(
      <ReplicationLag
        nodes={nodes}
        nodeStats={[
          stats('primary-1', {
            selfReportedRole: 'replica',
            externalUpstream: { ...upstream, connectionId: 'c1', offsetBehind: 2048 },
          }),
          stats('replica-1', { role: 'replica', masterLinkStatus: 'up' }),
        ]}
      />,
    );

    expect(screen.getByText(/read-only copy of another one/)).toBeTruthy();
    expect(
      screen.getByText('replicates from primary-1.use1.cache.amazonaws.com:6379'),
    ).toBeTruthy();
    expect(screen.getByText('2.00 KB')).toBeTruthy();
    expect(screen.queryByText('Issues Detected')).toBeNull();
    expect(screen.getByText('primary here, replica of an external primary')).toBeTruthy();
  });

  it('says how to measure the gap when the upstream is not a connection', () => {
    render(
      <ReplicationLag
        nodes={nodes}
        nodeStats={[
          stats('primary-1', { selfReportedRole: 'replica', externalUpstream: upstream }),
        ]}
      />,
    );

    expect(screen.getByText('unknown')).toBeTruthy();
    expect(screen.getByText(/Add the upstream cluster as a connection/)).toBeTruthy();
  });

  it('flags an upstream link that is down', () => {
    render(
      <ReplicationLag
        nodes={[node('primary-1', 'master')]}
        nodeStats={[
          stats('primary-1', {
            selfReportedRole: 'replica',
            externalUpstream: { ...upstream, linkStatus: 'down' },
          }),
        ]}
      />,
    );

    expect(screen.getByText('Link Down')).toBeTruthy();
    expect(screen.getByText('Issues Detected')).toBeTruthy();
    expect(screen.queryByText('No replication relationships found')).toBeNull();
  });
});
