import { Link } from 'react-router-dom';
import { Card, CardContent, CardHeader, CardTitle } from '../ui/card';
import { formatBytes } from '../../lib/utils';
import type { NodeStats } from '../../types/cluster';
import type { ClusterNode } from '../../types/metrics';

interface Props {
  nodes: ClusterNode[] | null | undefined;
  nodeStats: NodeStats[] | null | undefined;
  /** The node stats have not answered yet, as opposed to having answered with nothing. */
  loading?: boolean;
}

const isReplica = (node: ClusterNode) =>
  node.flags.includes('slave') || node.flags.includes('replica');

/**
 * The rest of the Dashboard reads one node's INFO: the node a cluster
 * connection happened to reach, which behind a configuration endpoint or a
 * load balancer can be any node, a replica included. This card puts the
 * cluster's own totals above it and names that node.
 */
export function ClusterTotalsCard({ nodes, nodeStats, loading = false }: Props) {
  if (!nodes || nodes.length === 0) return null;

  const primaries = nodes.filter((node) => node.flags.includes('master'));
  const replicas = nodes.filter(isReplica);
  const self = nodes.find((node) => node.flags.includes('myself'));
  const stats = nodeStats ?? [];
  const primaryStats = stats.filter((stat) => stat.role === 'master');
  const complete = stats.length >= nodes.length;

  const totals = [
    {
      title: 'Operations/sec',
      value: Math.round(primaryStats.reduce((sum, stat) => sum + stat.opsPerSec, 0)).toLocaleString(),
      subtitle: 'across the primaries',
    },
    {
      title: 'Memory Used',
      value: formatBytes(primaryStats.reduce((sum, stat) => sum + stat.memoryUsed, 0)),
      subtitle: 'across the primaries',
    },
    {
      title: 'Connected Clients',
      value: stats.reduce((sum, stat) => sum + stat.connectedClients, 0).toLocaleString(),
      subtitle: 'across every node',
    },
  ];

  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <CardTitle className="text-sm font-medium text-muted-foreground">
            Cluster totals · {primaries.length} {primaries.length === 1 ? 'primary' : 'primaries'},{' '}
            {replicas.length} {replicas.length === 1 ? 'replica' : 'replicas'}
          </CardTitle>
          <Link to="/cluster" className="text-sm text-primary hover:underline">
            Each node →
          </Link>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {stats.length === 0 ? (
          loading ? (
            <p className="text-sm text-muted-foreground">Reading the nodes…</p>
          ) : (
            <p className="text-sm text-yellow-600">
              None of the {nodes.length} nodes could be read, so there are no totals. The monitor
              must be able to reach every node at the address the cluster lists for it.
            </p>
          )
        ) : (
          <div className="grid gap-4 sm:grid-cols-3">
            {totals.map((total) => (
              <div key={total.title}>
                <div className="text-xs text-muted-foreground">{total.title}</div>
                <div className="text-2xl font-bold">{total.value}</div>
                <div className="text-xs text-muted-foreground">{total.subtitle}</div>
              </div>
            ))}
          </div>
        )}
        {stats.length > 0 && !complete && (
          <p className="text-xs text-yellow-600">
            From {stats.length} of {nodes.length} nodes: the others could not be read.
          </p>
        )}
        {self && (
          <p className="text-xs text-muted-foreground">
            The cards and charts below describe one node, the one this connection reached:{' '}
            <span className="font-mono">{self.address.split('@')[0]}</span>, a{' '}
            {isReplica(self) ? 'replica' : 'primary'}.
          </p>
        )}
      </CardContent>
    </Card>
  );
}
