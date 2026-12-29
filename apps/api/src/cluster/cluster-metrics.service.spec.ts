import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ClusterMetricsService } from './cluster-metrics.service';
import { ClusterDiscoveryService } from './cluster-discovery.service';
import { ConnectionRegistry } from '../connections/connection-registry.service';

describe('ClusterMetricsService', () => {
  let service: ClusterMetricsService;
  let mockDiscoveryService: {
    discoverNodes: jest.Mock;
    getNodeConnection: jest.Mock;
    evictNodeClient: jest.Mock;
    forgetTopology: jest.Mock;
    onIsolatedClient: jest.Mock;
    onOwnNodeClient: jest.Mock;
    releaseOwnNodeClient: jest.Mock;
  };
  let mockConnectionRegistry: {
    get: jest.Mock;
    getDefaultId: jest.Mock;
    list: jest.Mock;
    getConfig: jest.Mock;
    listMembers: jest.Mock;
    findConfigByHostPort: jest.Mock;
  };
  let mockClient: { call: jest.Mock; info: jest.Mock; slowlog: jest.Mock; status: string };

  const mockNodes = [
    {
      id: 'node1',
      address: '192.168.1.10:6379',
      role: 'master' as const,
      state: 'healthy',
      slots: [[0, 5460]],
    },
    {
      id: 'node2',
      address: '192.168.1.11:6379',
      role: 'replica' as const,
      state: 'healthy',
      masterId: 'node1',
      slots: [],
    },
  ];

  const mockSlowlog = [
    [1, 1234567890, 10000, ['GET', 'key1'], '127.0.0.1:12345', 'client1'],
    [2, 1234567891, 20000, ['SET', 'key2', 'value'], '127.0.0.1:12346', 'client2'],
  ];

  const mockInfoString = `# Server\r
redis_version:8.0.0\r
uptime_in_seconds:3600\r
\r
# Memory\r
used_memory:1048576\r
used_memory_peak:2097152\r
mem_fragmentation_ratio:1.2\r
\r
# Stats\r
instantaneous_ops_per_sec:100\r
instantaneous_input_kbps:50\r
instantaneous_output_kbps:75\r
\r
# Clients\r
connected_clients:10\r
blocked_clients:2\r
\r
# Replication\r
master_repl_offset:1000\r
role:master\r
\r
# CPU\r
used_cpu_sys:10.5\r
used_cpu_user:20.3\r
`;

  const serverWriteCommands = new Set(['json.set', 'vadd']);
  const serverKnownCommands = new Set(['get', 'info', 'json.set', 'vadd']);

  function commandInfoEntry(name: string): unknown {
    if (!serverKnownCommands.has(name)) {
      return null;
    }
    const flags = serverWriteCommands.has(name) ? ['write', 'denyoom'] : ['readonly', 'fast'];
    return [name, -2, flags, 1, 1, 1];
  }

  beforeEach(async () => {
    mockClient = {
      call: jest.fn().mockImplementation((cmd, ...args) => {
        if (cmd === 'SLOWLOG' && args[0] === 'GET') {
          return Promise.resolve(mockSlowlog);
        }
        if (cmd === 'CLIENT' && args[0] === 'LIST') {
          return Promise.resolve(
            'id=1 addr=127.0.0.1:12345 name=test age=10 idle=5 flags=N db=0 sub=0 psub=0 multi=-1 qbuf=0 qbuf-free=0 obl=0 oll=0 omem=0 events=r cmd=get user=default\n',
          );
        }
        if (cmd === 'CLUSTER' && args[0] === 'NODES') {
          return Promise.resolve(
            'node1 192.168.1.10:6379 master - 0 0 1 connected 0-5460\nnode2 192.168.1.11:6379 slave node1 0 0 2 connected\n',
          );
        }
        if (cmd === 'COMMANDLOG' && args[0] === 'GET') {
          return Promise.resolve([]);
        }
        if (cmd === 'COMMAND' && args[0] === 'INFO') {
          return Promise.resolve(
            args.slice(1).map((name: string) => {
              return commandInfoEntry(name);
            }),
          );
        }
        return Promise.resolve(null);
      }),
      info: jest.fn().mockResolvedValue(mockInfoString),
      slowlog: jest.fn().mockResolvedValue(mockSlowlog),
      status: 'ready',
    };

    mockDiscoveryService = {
      discoverNodes: jest.fn().mockResolvedValue(mockNodes),
      getNodeConnection: jest.fn().mockResolvedValue(mockClient),
      evictNodeClient: jest.fn(),
      forgetTopology: jest.fn(),
      onIsolatedClient: jest.fn(),
      onOwnNodeClient: jest.fn(),
      releaseOwnNodeClient: jest.fn(),
    };

    mockConnectionRegistry = {
      get: jest.fn().mockReturnValue({
        getClient: jest.fn().mockReturnValue(mockClient),
      }),
      getDefaultId: jest.fn().mockReturnValue('test-connection'),
      list: jest.fn().mockReturnValue([]),
      getConfig: jest.fn().mockReturnValue({ id: 'test-connection' }),
      listMembers: jest.fn().mockReturnValue([]),
      findConfigByHostPort: jest.fn().mockReturnValue(null),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClusterMetricsService,
        { provide: ClusterDiscoveryService, useValue: mockDiscoveryService },
        { provide: ConnectionRegistry, useValue: mockConnectionRegistry },
      ],
    }).compile();

    service = module.get<ClusterMetricsService>(ClusterMetricsService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('getClusterSlowlog', () => {
    it('should aggregate slowlogs from all nodes', async () => {
      const result = await service.getClusterSlowlog(100);

      expect(Array.isArray(result)).toBe(true);
      // Each entry should have nodeId and nodeAddress
      if (result.length > 0) {
        expect(result[0]).toHaveProperty('nodeId');
        expect(result[0]).toHaveProperty('nodeAddress');
        expect(result[0]).toHaveProperty('id');
        expect(result[0]).toHaveProperty('timestamp');
        expect(result[0]).toHaveProperty('duration');
        expect(result[0]).toHaveProperty('command');
      }
    });

    it('should sort by timestamp descending', async () => {
      const result = await service.getClusterSlowlog(100);

      for (let i = 1; i < result.length; i++) {
        expect(result[i - 1].timestamp).toBeGreaterThanOrEqual(result[i].timestamp);
      }
    });

    it('should respect limit parameter', async () => {
      const result = await service.getClusterSlowlog(1);

      // Should only return 1 entry (the most recent)
      expect(result.length).toBeLessThanOrEqual(1);
    });

    it('records the role the node reports for itself, alongside the topology role', async () => {
      const stats = await service.getClusterNodeStats();

      const replicaNode = stats.find((stat) => {
        return stat.nodeId === 'node2';
      });

      // The topology has demoted it; its own INFO has not caught up. That
      // disagreement is the data-loss window #413 detects.
      expect(replicaNode?.role).toBe('replica');
      expect(replicaNode?.selfReportedRole).toBe('master');
    });

    describe('a primary that follows a node outside the cluster', () => {
      const followerInfo = (masterHost: string) =>
        mockInfoString.replace(
          'master_repl_offset:1000\r\nrole:master\r\n',
          'role:slave\r\n' +
            `master_host:${masterHost}\r\n` +
            'master_port:6379\r\n' +
            'master_link_status:up\r\n' +
            'master_last_io_seconds_ago:2\r\n' +
            'slave_repl_offset:900\r\n' +
            'master_replid:abc\r\n' +
            'master_repl_offset:900\r\n',
        );
      const primaryStats = async () =>
        (await service.getClusterNodeStats()).find((stat) => stat.nodeId === 'node1');

      it('reports the upstream and how far behind it the node is', async () => {
        mockClient.info.mockResolvedValue(followerInfo('primary-region.example.com'));
        mockConnectionRegistry.findConfigByHostPort.mockReturnValue({ id: 'upstream-conn' });
        const getInfo = jest
          .fn()
          .mockResolvedValue({ replication: { master_replid: 'abc', master_repl_offset: '1500' } });
        mockConnectionRegistry.get.mockReturnValue({ getInfo });

        const stats = await primaryStats();

        expect(mockConnectionRegistry.findConfigByHostPort).toHaveBeenCalledWith(
          'primary-region.example.com',
          6379,
        );
        expect(getInfo).toHaveBeenCalledWith(['replication']);
        expect(stats?.externalUpstream).toEqual({
          address: 'primary-region.example.com:6379',
          linkStatus: 'up',
          lastIoSecondsAgo: 2,
          connectionId: 'upstream-conn',
          offsetBehind: 600,
        });
      });

      it('leaves the gap unset when the upstream is not a registered connection', async () => {
        mockClient.info.mockResolvedValue(followerInfo('primary-region.example.com'));

        const stats = await primaryStats();

        expect(stats?.externalUpstream).toEqual({
          address: 'primary-region.example.com:6379',
          linkStatus: 'up',
          lastIoSecondsAgo: 2,
        });
      });

      it('leaves the gap unset when the upstream is on another replication history', async () => {
        mockClient.info.mockResolvedValue(followerInfo('primary-region.example.com'));
        mockConnectionRegistry.findConfigByHostPort.mockReturnValue({ id: 'upstream-conn' });
        mockConnectionRegistry.get.mockReturnValue({
          getInfo: jest
            .fn()
            .mockResolvedValue({ replication: { master_replid: 'other', master_repl_offset: '1500' } }),
        });

        const stats = await primaryStats();

        expect(stats?.externalUpstream?.connectionId).toBe('upstream-conn');
        expect(stats?.externalUpstream?.offsetBehind).toBeUndefined();
      });

      it('does not report a primary that follows another node of the cluster', async () => {
        mockClient.info.mockResolvedValue(followerInfo('192.168.1.11'));

        const stats = await primaryStats();

        expect(stats?.selfReportedRole).toBe('replica');
        expect(stats?.externalUpstream).toBeUndefined();
      });

      it('returns the node stats without the gap when the upstream does not answer', async () => {
        jest.useFakeTimers();
        try {
          mockClient.info.mockResolvedValue(followerInfo('primary-region.example.com'));
          mockConnectionRegistry.findConfigByHostPort.mockReturnValue({ id: 'upstream-conn' });
          mockConnectionRegistry.get.mockReturnValue({ getInfo: () => new Promise(() => undefined) });

          const pending = primaryStats();
          await jest.advanceTimersByTimeAsync(5000);
          const stats = await pending;

          expect(stats?.externalUpstream).toMatchObject({ connectionId: 'upstream-conn', linkStatus: 'up' });
          expect(stats?.externalUpstream?.offsetBehind).toBeUndefined();
        } finally {
          jest.useRealTimers();
        }
      });

      it('reads a cluster node on another port as the same cluster', async () => {
        mockClient.info.mockResolvedValue(
          followerInfo('192.168.1.11').replace('master_port:6379', 'master_port:6380'),
        );

        expect((await primaryStats())?.externalUpstream).toBeUndefined();
      });

      it('does not report a node the cluster lists as a replica', async () => {
        mockClient.info.mockResolvedValue(followerInfo('primary-region.example.com'));

        const stats = (await service.getClusterNodeStats()).find((stat) => stat.nodeId === 'node2');

        expect(stats?.externalUpstream).toBeUndefined();
      });
    });

    it('leaves write calls unread unless the caller asks for commandstats', async () => {
      const stats = await service.getClusterNodeStats();

      expect(stats[0].writeCommandCalls).toBeUndefined();
      expect(mockClient.info).not.toHaveBeenCalledWith('commandstats');
    });

    it('totals only write commands when commandstats is requested', async () => {
      mockClient.info.mockImplementation((section?: string) => {
        if (section === 'commandstats') {
          return Promise.resolve(
            '# Commandstats\r\n' +
              'cmdstat_get:calls=900,usec=1000,usec_per_call=1.11,rejected_calls=0,failed_calls=0\r\n' +
              'cmdstat_set:calls=30,usec=500,usec_per_call=16.67,rejected_calls=0,failed_calls=0\r\n' +
              'cmdstat_hset:calls=12,usec=200,usec_per_call=16.67,rejected_calls=0,failed_calls=0\r\n',
          );
        }
        return Promise.resolve(mockInfoString);
      });

      const stats = await service.getClusterNodeStats(undefined, { includeCommandStats: true });

      expect(stats[0].writeCommandCalls).toBe(42);
    });

    it('counts a module write the server classifies', async () => {
      mockClient.info.mockImplementation((section?: string) => {
        if (section === 'commandstats') {
          return Promise.resolve(
            '# Commandstats\r\n' +
              'cmdstat_get:calls=900,usec=1000,usec_per_call=1.11,rejected_calls=0,failed_calls=0\r\n' +
              'cmdstat_json.set:calls=40,usec=800,usec_per_call=20,rejected_calls=0,failed_calls=0\r\n',
          );
        }
        return Promise.resolve(mockInfoString);
      });

      const stats = await service.getClusterNodeStats(undefined, { includeCommandStats: true });

      expect(stats[0].writeCommandCalls).toBe(40);
    });

    it('reports no write calls rather than zero when the traffic cannot be classified', async () => {
      mockClient.info.mockImplementation((section?: string) => {
        if (section === 'commandstats') {
          return Promise.resolve(
            '# Commandstats\r\n' +
              'cmdstat_get:calls=900,usec=1000,usec_per_call=1.11,rejected_calls=0,failed_calls=0\r\n' +
              'cmdstat_mysteryctl:calls=40,usec=800,usec_per_call=20,rejected_calls=0,failed_calls=0\r\n',
          );
        }
        return Promise.resolve(mockInfoString);
      });

      const stats = await service.getClusterNodeStats(undefined, { includeCommandStats: true });

      expect(stats[0].writeCommandCalls).toBeUndefined();
    });

    it('counts a core write the built-in list does not name', async () => {
      mockClient.info.mockImplementation((section?: string) => {
        if (section === 'commandstats') {
          return Promise.resolve(
            '# Commandstats\r\n' +
              'cmdstat_vadd:calls=12,usec=800,usec_per_call=20,rejected_calls=0,failed_calls=0\r\n',
          );
        }
        return Promise.resolve(mockInfoString);
      });

      const stats = await service.getClusterNodeStats(undefined, { includeCommandStats: true });

      expect(stats[0].writeCommandCalls).toBe(12);
    });

    it('reports zero write calls when the node served only core reads', async () => {
      mockClient.info.mockImplementation((section?: string) => {
        if (section === 'commandstats') {
          return Promise.resolve(
            '# Commandstats\r\n' +
              'cmdstat_get:calls=900,usec=1000,usec_per_call=1.11,rejected_calls=0,failed_calls=0\r\n',
          );
        }
        return Promise.resolve(mockInfoString);
      });

      const stats = await service.getClusterNodeStats(undefined, { includeCommandStats: true });

      expect(stats[0].writeCommandCalls).toBe(0);
    });

    it('reports no write calls rather than zero when the node has no commandstats', async () => {
      mockClient.info.mockImplementation((section?: string) => {
        if (section === 'commandstats') {
          return Promise.reject(new Error('ERR unknown section'));
        }
        return Promise.resolve(mockInfoString);
      });

      const stats = await service.getClusterNodeStats(undefined, { includeCommandStats: true });

      expect(stats.length).toBeGreaterThan(0);
      expect(stats[0].writeCommandCalls).toBeUndefined();
    });

    it('reads only the nodes the caller asked for', async () => {
      const stats = await service.getClusterNodeStats(undefined, { nodeIds: ['node2'] });

      expect(stats.map((stat) => stat.nodeId)).toEqual(['node2']);
      expect(mockDiscoveryService.getNodeConnection).toHaveBeenCalledTimes(1);
    });

    it('reads nothing when the caller asked for an empty set of nodes', async () => {
      const stats = await service.getClusterNodeStats(undefined, { nodeIds: [] });

      expect(stats).toEqual([]);
      expect(mockDiscoveryService.getNodeConnection).not.toHaveBeenCalled();
    });

    it('should handle errors from individual nodes gracefully', async () => {
      mockDiscoveryService.getNodeConnection.mockRejectedValueOnce(new Error('Connection failed'));

      const result = await service.getClusterSlowlog(100);

      // Should still return results from other nodes
      expect(Array.isArray(result)).toBe(true);
    });
  });

  describe('getClusterClients', () => {
    it('should aggregate clients from all nodes', async () => {
      const result = await service.getClusterClients();

      expect(Array.isArray(result)).toBe(true);

      if (result.length > 0) {
        expect(result[0]).toHaveProperty('id');
        expect(result[0]).toHaveProperty('addr');
        expect(result[0]).toHaveProperty('nodeId');
        expect(result[0]).toHaveProperty('nodeAddress');
      }
    });

    it('should handle errors from individual nodes gracefully', async () => {
      mockDiscoveryService.getNodeConnection.mockRejectedValueOnce(new Error('Connection failed'));

      const result = await service.getClusterClients();

      // Should still return results from other nodes
      expect(Array.isArray(result)).toBe(true);
    });

    it('asks the given connection\'s nodes', async () => {
      await service.getClusterClients('conn-2');

      expect(mockDiscoveryService.discoverNodes).toHaveBeenCalledWith('conn-2');
      expect(mockDiscoveryService.getNodeConnection).toHaveBeenCalledWith(expect.any(String), 'conn-2');
    });
  });

  describe('getClusterCommandlog', () => {
    it('should aggregate commandlogs from all nodes', async () => {
      const result = await service.getClusterCommandlog('slow', 100);

      expect(Array.isArray(result)).toBe(true);
    });

    it('should sort by timestamp descending', async () => {
      const mockCommandlog = [
        [1, 1234567890, 10000, ['GET', 'key1'], '127.0.0.1:12345', 'client1', 'slow'],
        [2, 1234567891, 20000, ['SET', 'key2'], '127.0.0.1:12346', 'client2', 'slow'],
      ];

      const mockClientWithCommandlog = {
        call: jest.fn().mockImplementation((cmd, ...args) => {
          if (cmd === 'COMMANDLOG' && args[0] === 'GET') {
            return Promise.resolve(mockCommandlog);
          }
          return Promise.resolve(null);
        }),
        status: 'ready',
      };

      mockDiscoveryService.getNodeConnection.mockResolvedValue(mockClientWithCommandlog);

      const result = await service.getClusterCommandlog('slow', 100);

      for (let i = 1; i < result.length; i++) {
        expect(result[i - 1].timestamp).toBeGreaterThanOrEqual(result[i].timestamp);
      }
    });

    it('should handle nodes that do not support commandlog', async () => {
      const errorClient = {
        call: jest.fn().mockRejectedValue(new Error('ERR unknown command')),
        status: 'ready',
      };

      mockDiscoveryService.getNodeConnection.mockResolvedValue(errorClient);

      const result = await service.getClusterCommandlog('slow', 100);

      expect(Array.isArray(result)).toBe(true);
    });

    it('asks the given connection\'s nodes', async () => {
      await service.getClusterCommandlog('slow', 100, 'conn-2');

      expect(mockDiscoveryService.discoverNodes).toHaveBeenCalledWith('conn-2');
      expect(mockDiscoveryService.getNodeConnection).toHaveBeenCalledWith(expect.any(String), 'conn-2');
    });
  });

  describe('getClusterNodeStats', () => {
    it('should return stats for all healthy nodes', async () => {
      const stats = await service.getClusterNodeStats();

      expect(Array.isArray(stats)).toBe(true);

      if (stats.length > 0) {
        const stat = stats[0];
        expect(stat).toHaveProperty('nodeId');
        expect(stat).toHaveProperty('nodeAddress');
        expect(stat).toHaveProperty('role');
        expect(stat).toHaveProperty('memoryUsed');
        expect(stat).toHaveProperty('opsPerSec');
        expect(stat).toHaveProperty('connectedClients');
        expect(typeof stat.memoryUsed).toBe('number');
      }
    });

    it('should parse memory stats correctly', async () => {
      const stats = await service.getClusterNodeStats();

      if (stats.length > 0) {
        expect(stats[0].memoryUsed).toBe(1048576);
        expect(stats[0].memoryPeak).toBe(2097152);
        expect(stats[0].memoryFragmentationRatio).toBe(1.2);
      }
    });

    it('should parse client stats correctly', async () => {
      const stats = await service.getClusterNodeStats();

      if (stats.length > 0) {
        expect(stats[0].connectedClients).toBe(10);
        expect(stats[0].blockedClients).toBe(2);
      }
    });

    it('should parse network stats correctly', async () => {
      const stats = await service.getClusterNodeStats();

      if (stats.length > 0) {
        expect(stats[0].opsPerSec).toBe(100);
        expect(stats[0].inputKbps).toBe(50);
        expect(stats[0].outputKbps).toBe(75);
      }
    });

    it('should handle errors from individual nodes gracefully', async () => {
      mockDiscoveryService.getNodeConnection.mockRejectedValueOnce(new Error('Connection failed'));

      const stats = await service.getClusterNodeStats();

      // Should return stats from other nodes
      expect(Array.isArray(stats)).toBe(true);
    });
  });

  describe('getNodeInfo', () => {
    it('should return info for specific node', async () => {
      const info = await service.getNodeInfo('node1');

      expect(info).toBeDefined();
      expect(typeof info).toBe('object');
    });

    it('asks the given connection\'s node', async () => {
      await service.getNodeInfo('node1', 'conn-2');

      expect(mockDiscoveryService.getNodeConnection).toHaveBeenCalledWith('node1', 'conn-2');
    });
  });

  describe('getSlotMigrations', () => {
    const primaries = [
      { id: 'abc123node1', address: '192.168.1.10:6379', flags: ['master'], role: 'master' as const, state: 'healthy', slots: [[0, 5460]] },
      { id: 'def456node2', address: '192.168.1.11:6379', flags: ['master'], role: 'master' as const, state: 'healthy', slots: [[5461, 10922]] },
      { id: 'fff789node3', address: '192.168.1.12:6379', flags: ['master'], role: 'master' as const, state: 'healthy', slots: [] },
    ];

    function nodeClients(
      byNode: Record<
        string,
        {
          nodes?: string;
          nodesError?: Error;
          jobs?: unknown;
          jobsError?: Error;
          tasks?: unknown;
          tasksError?: Error;
        }
      >,
    ) {
      const calls: string[] = [];
      mockDiscoveryService.getNodeConnection.mockImplementation(async (nodeId: string) => ({
        status: 'ready',
        call: jest.fn(async (cmd: string, sub: string, ...rest: string[]) => {
          calls.push([nodeId, cmd, sub, ...rest].join(' '));
          const reply = byNode[nodeId] ?? {};
          if (cmd === 'CLUSTER' && sub === 'NODES') {
            if (reply.nodesError) throw reply.nodesError;
            return reply.nodes ?? '';
          }
          if (cmd === 'CLUSTER' && sub === 'GETSLOTMIGRATIONS') {
            if (reply.jobsError) throw reply.jobsError;
            return reply.jobs ?? [];
          }
          if (cmd === 'CLUSTER' && sub === 'MIGRATION') {
            if (reply.tasksError) throw reply.tasksError;
            if (reply.tasks === undefined) {
              throw new Error("ERR unknown subcommand 'MIGRATION'. Try CLUSTER HELP.");
            }
            return reply.tasks;
          }
          return null;
        }),
      }));
      return calls;
    }

    const ownNodes = (nodeId: string) => {
      const node = primaries.find((primary) => primary.id === nodeId)!;
      return `${node.id} ${node.address}@16379 myself,master - 0 0 1 connected\n`;
    };

    function ownNodeClient(call: (...args: any[]) => Promise<unknown>) {
      const client = { status: 'ready', call: jest.fn(call), disconnect: jest.fn() };
      mockDiscoveryService.onOwnNodeClient.mockImplementation(
        async (_id: string, _timeoutMs: number, run: (own: typeof client) => Promise<unknown>) => {
          try {
            return await run(client);
          } catch (error) {
            client.disconnect();
            throw error;
          }
        },
      );
      return client;
    }

    it('should return empty array when no migrations', async () => {
      const migrations = await service.getSlotMigrations();

      expect(Array.isArray(migrations)).toBe(true);
      expect(migrations.length).toBe(0);
    });

    it('reads legacy MIGRATING markers from the node that owns them', async () => {
      // The marker is only on node1's own line, which only node1 reports.
      mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
      nodeClients({
        abc123node1: {
          nodes:
            'abc123node1 192.168.1.10:6379 myself,master - 0 0 1 connected 0-5460 [5461->-def456]\n' +
            'def456node2 192.168.1.11:6379 master - 0 0 2 connected 5461-10922\n',
        },
      });

      const migrations = await service.getSlotMigrations('conn-1');

      expect(migrations).toEqual([
        expect.objectContaining({ slot: 5461, sourceNodeId: 'abc123node1', targetNodeId: 'def456node2', state: 'migrating' }),
      ]);
      expect(mockDiscoveryService.discoverNodes).toHaveBeenCalledWith('conn-1');
    });

    it('reports an atomic slot migration job once, from either end', async () => {
      mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
      const job = (operation: string) => [
        'name', 'job-1', 'operation', operation, 'slot_ranges', '0-1365',
        'target_node', 'fff789node3', 'source_node', 'abc123node1', 'state', 'snapshotting',
      ];
      nodeClients({
        abc123node1: { jobs: [job('EXPORT')] },
        fff789node3: { jobs: [job('IMPORT')] },
      });

      const migrations = await service.getSlotMigrations();

      expect(migrations).toHaveLength(1);
      expect(migrations[0]).toEqual(
        expect.objectContaining({
          slot: 0,
          slotRange: '0-1365',
          sourceNodeId: 'abc123node1',
          sourceAddress: '192.168.1.10:6379',
          targetNodeId: 'fff789node3',
          targetAddress: '192.168.1.12:6379',
          state: 'migrating',
          phase: 'snapshotting',
        }),
      );
    });

    it('leaves an endpoint blank when a job does not name its node', async () => {
      mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
      nodeClients({
        fff789node3: {
          jobs: [['name', 'job-1', 'operation', 'IMPORT', 'slot_ranges', '0-10', 'target_node', 'fff789node3', 'state', 'snapshotting']],
        },
      });

      const [migration] = await service.getSlotMigrations();

      expect(migration).toEqual(expect.objectContaining({ sourceNodeId: '', sourceAddress: '', targetNodeId: 'fff789node3' }));
    });

    it('ignores finished atomic jobs and servers without GETSLOTMIGRATIONS', async () => {
      mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
      nodeClients({
        abc123node1: { jobs: [['name', 'done', 'operation', 'EXPORT', 'slot_ranges', '1-2', 'state', 'success']] },
        def456node2: { jobsError: new Error('ERR unknown subcommand') },
      });

      await expect(service.getSlotMigrations()).resolves.toEqual([]);
    });

    describe('readSlotMigrations', () => {
      const job = (fields: Record<string, string | number>) => Object.entries(fields).flat();
      const running = {
        name: 'job-1',
        operation: 'EXPORT',
        slot_ranges: '0-1365',
        target_node: 'fff789node3',
        source_node: 'abc123node1',
        create_time: 1_700_000_000,
        last_update_time: 1_700_000_060,
        last_ack_time: 1_700_000_090,
        state: 'snapshotting',
        message: '',
        cow_size: 0,
        remaining_repl_size: 4096,
      };

      it('gives a running job its name, its times in milliseconds and its backlog', async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
        nodeClients({ abc123node1: { jobs: [job(running)] } });

        const report = await service.readSlotMigrations('conn-1');

        expect(report.migrations).toEqual([
          expect.objectContaining({
            jobName: 'job-1',
            lastUpdateAt: 1_700_000_060_000,
            remainingReplBytes: 4096,
            phase: 'snapshotting',
          }),
        ]);
        expect(report.migrations[0]).not.toHaveProperty('lastAckAt');
        expect(report.failed).toEqual([]);
      });

      it('leaves out a time the server did not send', async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
        const { remaining_repl_size: _backlog, ...withoutBacklog } = running;
        nodeClients({ abc123node1: { jobs: [job({ ...withoutBacklog, last_update_time: 'soon' })] } });

        const [migration] = (await service.readSlotMigrations('conn-1')).migrations;

        expect(migration.lastUpdateAt).toBeUndefined();
        expect(migration.remainingReplBytes).toBeUndefined();
      });

      it('lists a failed job once, with what the server said about it', async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
        const failed = { ...running, state: 'failed', message: 'Connection lost to target' };
        nodeClients({
          abc123node1: { jobs: [job(failed)] },
          fff789node3: { jobs: [job({ ...failed, operation: 'IMPORT' })] },
        });

        const report = await service.readSlotMigrations('conn-1');

        expect(report.migrations).toEqual([]);
        expect(report.failed).toEqual([
          {
            jobName: 'job-1',
            slotRange: '0-1365',
            sourceNodeId: 'abc123node1',
            sourceAddress: '192.168.1.10:6379',
            targetNodeId: 'fff789node3',
            targetAddress: '192.168.1.12:6379',
            message: 'Connection lost to target',
            listedByNodeIds: expect.arrayContaining(['abc123node1', 'fff789node3']),
          },
        ]);
        expect(report.failed[0].listedByNodeIds).toHaveLength(2);
      });

      it('names only the node that lists a failed job', async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
        const failed = { ...running, state: 'failed', operation: 'IMPORT' };
        nodeClients({ fff789node3: { jobs: [job(failed)] } });

        const report = await service.readSlotMigrations('conn-1');

        expect(report.failed).toEqual([
          expect.objectContaining({ jobName: 'job-1', listedByNodeIds: ['fff789node3'] }),
        ]);
      });

      it.each(['success', 'cancelled'])('does not list a job that ended as %s', async (state) => {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
        nodeClients({ abc123node1: { jobs: [job({ ...running, state })] } });

        const report = await service.readSlotMigrations('conn-1');

        expect(report.migrations).toEqual([]);
        expect(report.failed).toEqual([]);
      });

      it.each(['success', 'cancelled', 'failed'])(
        'names a job that ended as %s among the finished ones',
        async (state) => {
          mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
          nodeClients({ abc123node1: { jobs: [job({ ...running, state })] } });

          const report = await service.readSlotMigrations('conn-1');

          expect(report.finishedJobs).toEqual(['job-1']);
        },
      );

      it.each([
        ['success', []],
        ['cancelled', ['job-1']],
        ['failed', []],
      ])('names a job that ended as %s among the cancelled ones only when cancelled', async (state, cancelled) => {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
        nodeClients({ abc123node1: { jobs: [job({ ...running, state })] } });

        const report = await service.readSlotMigrations('conn-1');

        expect(report.cancelledJobs).toEqual(cancelled);
      });

      it('does not name a running job among the finished ones', async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
        nodeClients({ abc123node1: { jobs: [job(running)] } });

        const report = await service.readSlotMigrations('conn-1');

        expect(report.finishedJobs).toEqual([]);
      });

      it('names the primaries that answered', async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
        nodeClients({ def456node2: { nodesError: new Error('timeout'), jobsError: new Error('timeout') } });

        const report = await service.readSlotMigrations('conn-1');

        expect(report.complete).toBe(false);
        expect(report.markersComplete).toBe(false);
        expect([...report.readNodeIds].sort()).toEqual(['abc123node1', 'fff789node3']);
      });

      it('counts the markers of primaries that may not list their migration jobs', async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
        const noperm = {
          jobsError: new Error("NOPERM User betterdb has no permissions to run the 'cluster|getslotmigrations' command"),
        };
        nodeClients({ abc123node1: noperm, def456node2: noperm, fff789node3: noperm });
        const warn = jest.spyOn((service as unknown as { logger: Logger }).logger, 'warn').mockImplementation(() => undefined);

        const report = await service.readSlotMigrations('conn-1');

        expect([...report.readNodeIds].sort()).toEqual(['abc123node1', 'def456node2', 'fff789node3']);
        expect(report.jobsReadNodeIds).toEqual([]);
        expect(report.markersComplete).toBe(true);
        expect(report.complete).toBe(false);
        expect(warn).toHaveBeenCalledTimes(1);
      });

      it('keeps both ends of an atomic job for the watch', async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
        nodeClients({
          abc123node1: { jobs: [job(running)] },
          fff789node3: { jobs: [job({ ...running, operation: 'IMPORT', state: 'receiving-snapshot' })] },
        });

        const report = await service.readSlotMigrations('conn-1');

        expect(report.migrations).toEqual([expect.objectContaining({ state: 'migrating' })]);
        expect(report.jobViews.map((view) => view.state).sort()).toEqual(['importing', 'migrating']);
      });

      it.each([
        ['first', [primaries[1], primaries[2], primaries[0]]],
        ['last', [primaries[2], primaries[1], primaries[0]]],
      ])('names both nodes of a job when a node that only follows it is read %s', async (_, order) => {
        const { source_node: _source, target_node: _target, ...ends } = running;
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce(order);
        nodeClients({
          def456node2: { jobs: [job({ ...ends, operation: 'IMPORT', state: 'occurring-on-primary' })] },
          fff789node3: { jobs: [job({ ...running, operation: 'IMPORT', state: 'waiting-for-paused' })] },
        });

        const report = await service.readSlotMigrations('conn-1');

        expect(report.migrations).toEqual([
          expect.objectContaining({ sourceNodeId: 'abc123node1', targetNodeId: 'fff789node3' }),
        ]);
      });

      it("leaves the connection's kept own-node socket alone when a read reaches a primary", async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
        nodeClients({});

        await service.readSlotMigrations('conn-1');

        expect(mockDiscoveryService.releaseOwnNodeClient).not.toHaveBeenCalled();
        expect(mockDiscoveryService.onOwnNodeClient).not.toHaveBeenCalled();
      });

      it('says that it read the primaries when it did', async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
        nodeClients({});

        const report = await service.readSlotMigrations('conn-1');

        expect(report.ownNodeOnly).toBe(false);
      });

      it('says so when no primary could be dialed and it read its own node instead', async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValue(primaries);
        mockDiscoveryService.getNodeConnection.mockRejectedValue(new Error('connect ETIMEDOUT'));
        ownNodeClient(async (_cmd: string, sub: string) =>
          sub === 'NODES' ? ownNodes('abc123node1') : [job(running)],
        );

        const report = await service.readSlotMigrations('conn-1');

        expect(report.ownNodeOnly).toBe(true);
        expect(report.complete).toBe(false);
        expect(report.migrations).toHaveLength(1);
      });

      it("reads only the connection's own node when asked to", async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValue(primaries);
        mockDiscoveryService.getNodeConnection.mockClear();
        ownNodeClient(async (_cmd: string, sub: string) =>
          sub === 'NODES' ? ownNodes('abc123node1') : [job(running)],
        );

        const report = await service.readSlotMigrations('conn-1', { ownNodeOnly: true });

        expect(mockDiscoveryService.getNodeConnection).not.toHaveBeenCalled();
        expect(report.ownNodeOnly).toBe(true);
        expect(report.complete).toBe(false);
        expect(report.readNodeIds).toHaveLength(1);
        expect(report.migrations).toHaveLength(1);
      });

      it('files the own-node read under the node its own socket reached', async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValue([
          { ...primaries[0], flags: ['myself', 'master'] },
          primaries[1],
          primaries[2],
        ]);
        mockDiscoveryService.getNodeConnection.mockRejectedValue(new Error('connect ETIMEDOUT'));
        ownNodeClient(async (_cmd: string, sub: string) =>
          sub === 'NODES' ? ownNodes('def456node2') : [],
        );

        const report = await service.readSlotMigrations('conn-1');

        expect(report.readNodeIds).toEqual(['def456node2']);
        expect(report.jobsReadNodeIds).toEqual(['def456node2']);
      });

      it('names no node read when the own node does not answer CLUSTER NODES', async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValue(primaries);
        mockDiscoveryService.getNodeConnection.mockRejectedValue(new Error('connect ETIMEDOUT'));
        ownNodeClient(async (_cmd: string, sub: string) => {
          if (sub === 'NODES') throw new Error('Connection is closed.');
          return [job(running)];
        });

        const report = await service.readSlotMigrations('conn-1');

        expect(report.readNodeIds).toEqual([]);
        expect(report.jobsReadNodeIds).toEqual([]);
        expect(report.complete).toBe(false);
      });

      it('counts a primary without the command as one that answered', async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
        nodeClients({ def456node2: { jobsError: new Error("ERR unknown subcommand 'GETSLOTMIGRATIONS'") } });

        const report = await service.readSlotMigrations('conn-1');

        expect(report.complete).toBe(true);
        expect(report.readNodeIds).toHaveLength(3);
        expect(report.jobsReadNodeIds).toHaveLength(3);
      });

      describe('a primary without the command', () => {
        const FIVE_MINUTES_MS = 5 * 60_000;
        const watchRead = (connectionId: string) =>
          service.readSlotMigrations(connectionId, { rememberNodesWithoutJobs: true });
        let asked: string[];
        let now: number;

        beforeEach(() => {
          asked = [];
          now = 1_700_000_000_000;
          jest.spyOn(Date, 'now').mockImplementation(() => now);
          mockDiscoveryService.discoverNodes.mockResolvedValue(primaries);
          mockDiscoveryService.getNodeConnection.mockImplementation(async (nodeId: string) => ({
            status: 'ready',
            call: jest.fn(async (_cmd: string, sub: string) => {
              if (sub === 'NODES') return '';
              if (sub === 'GETSLOTMIGRATIONS') asked.push(nodeId);
              if (nodeId === 'def456node2') throw new Error(`ERR unknown subcommand '${sub}'`);
              return [];
            }),
          }));
        });

        afterEach(() => {
          jest.restoreAllMocks();
        });

        it('is not asked again on the next read of the watch', async () => {
          await watchRead('conn-1');
          asked = [];
          now += 30_000;

          const report = await watchRead('conn-1');

          expect(asked.sort()).toEqual(['abc123node1', 'fff789node3']);
          expect(report.complete).toBe(true);
          expect(report.jobsReadNodeIds).toHaveLength(3);
        });

        it('is asked again by the watch after five minutes, in case it was upgraded', async () => {
          await watchRead('conn-1');
          asked = [];
          now += FIVE_MINUTES_MS;

          await watchRead('conn-1');

          expect(asked.sort()).toEqual(['abc123node1', 'def456node2', 'fff789node3']);
        });

        it('is remembered per connection', async () => {
          await watchRead('conn-1');
          asked = [];

          await watchRead('conn-2');

          expect(asked).toContain('def456node2');
        });

        it('is asked again at once by the migration check and the dashboard', async () => {
          await watchRead('conn-1');
          asked = [];

          await service.checkSlotMigrations('conn-1');

          expect(asked).toContain('def456node2');

          asked = [];
          await service.getSlotMigrations('conn-1');

          expect(asked).toContain('def456node2');
        });
      });

      describe('a Redis 8.4+ primary', () => {
        const unknownJobs = new Error(
          "ERR unknown subcommand 'GETSLOTMIGRATIONS'. Try CLUSTER HELP.",
        );
        const TASK_ID = '7f3a9c0e1b2d4f6a8c0e1b2d4f6a8c0e1b2d4f6a';
        const migrate = {
          id: TASK_ID,
          slots: '0-1365',
          source: 'abc123node1',
          dest: 'fff789node3',
          operation: 'migrate',
          state: 'send-bulk-and-stream',
          last_error: '',
          retries: 0,
          create_time: 1_700_000_000_000,
          start_time: 1_700_000_000_100,
          end_time: -1,
          write_pause_ms: 0,
        };
        const importing = { ...migrate, operation: 'import', state: 'accumulate-buffer' };

        it('is asked for its migration tasks when it does not know GETSLOTMIGRATIONS', async () => {
          mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
          const calls = nodeClients({
            abc123node1: { jobsError: unknownJobs, tasks: [job(migrate)] },
            def456node2: { jobsError: unknownJobs, tasks: [] },
            fff789node3: { jobsError: unknownJobs, tasks: [job(importing)] },
          });

          const report = await service.readSlotMigrations('conn-1');

          expect(calls).toContain('abc123node1 CLUSTER MIGRATION STATUS ALL');
          expect(report.migrations).toEqual([
            {
              slot: 0,
              slotRange: '0-1365',
              sourceNodeId: 'abc123node1',
              sourceAddress: '192.168.1.10:6379',
              targetNodeId: 'fff789node3',
              targetAddress: '192.168.1.12:6379',
              state: 'migrating',
              phase: 'send-bulk-and-stream',
              retries: 0,
              jobName: TASK_ID,
            },
          ]);
          expect(report.jobViews).toHaveLength(2);
          expect(report.complete).toBe(true);
          expect(report.jobsReadNodeIds).toHaveLength(3);
        });

        it('holds the migration check while a task runs', async () => {
          mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
          nodeClients({
            abc123node1: { jobsError: unknownJobs, tasks: [job(migrate)] },
            def456node2: { jobsError: unknownJobs, tasks: [] },
            fff789node3: { jobsError: unknownJobs, tasks: [job(importing)] },
          });

          const check = await service.checkSlotMigrations('conn-1');

          expect(check.complete).toBe(true);
          expect(check.migrations).toEqual([expect.objectContaining({ jobName: TASK_ID })]);
        });

        it.each(['completed', 'canceled'])(
          'names a task that ended as %s among the finished ones',
          async (state) => {
            mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
            nodeClients({
              abc123node1: {
                jobsError: unknownJobs,
                tasks: [job({ ...migrate, state, end_time: 1_700_000_090_000 })],
              },
            });

            const report = await service.readSlotMigrations('conn-1');

            expect(report.migrations).toEqual([]);
            expect(report.failed).toEqual([]);
            expect(report.finishedJobs).toEqual([TASK_ID]);
            expect(report.cancelledJobs).toEqual(state === 'canceled' ? [TASK_ID] : []);
          },
        );

        const failed = {
          state: 'failed',
          last_error: 'Main channel - Connection timeout (state: failed, rdb_channel_state: none)',
          retries: 3,
        };

        it('keeps a failed import as running, because its target retries it', async () => {
          mockDiscoveryService.discoverNodes.mockResolvedValue(primaries);
          nodeClients({
            abc123node1: { jobsError: unknownJobs, tasks: [job({ ...migrate, ...failed })] },
            fff789node3: { jobsError: unknownJobs, tasks: [job({ ...importing, ...failed })] },
          });

          const report = await service.readSlotMigrations('conn-1');
          const check = await service.checkSlotMigrations('conn-1');

          expect(report.migrations).toEqual([
            expect.objectContaining({
              jobName: TASK_ID,
              state: 'importing',
              phase: 'failed',
              sourceNodeId: 'abc123node1',
              targetNodeId: 'fff789node3',
              retries: 3,
              lastError: failed.last_error,
            }),
          ]);
          expect(report.jobViews).toHaveLength(1);
          expect(report.failed).toEqual([]);
          expect(report.finishedJobs).toEqual([]);
          expect(check).toEqual({
            migrations: [expect.objectContaining({ jobName: TASK_ID })],
            complete: true,
          });
        });

        it('leaves out a failed task on its source, which keeps it until a new request', async () => {
          mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
          nodeClients({
            abc123node1: { jobsError: unknownJobs, tasks: [job({ ...migrate, ...failed })] },
          });

          const report = await service.readSlotMigrations('conn-1');

          expect(report.migrations).toEqual([]);
          expect(report.jobViews).toEqual([]);
          expect(report.failed).toEqual([]);
          expect(report.finishedJobs).toEqual([]);
          expect(report.complete).toBe(true);
        });

        it.each([
          ['it times out', { tasksError: new Error('Command timed out') }],
          ['its reply is not a list of tasks', { tasks: 'OK' }],
        ])('is incomplete when %s', async (_, reply) => {
          mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
          nodeClients({ def456node2: { jobsError: unknownJobs, ...reply } });

          const report = await service.readSlotMigrations('conn-1');

          expect(report.complete).toBe(false);
          expect(report.jobsReadNodeIds).not.toContain('def456node2');
          expect(report.readNodeIds).toContain('def456node2');
        });

        describe('whose monitoring user may not run CLUSTER MIGRATION', () => {
          const noperm = {
            jobsError: unknownJobs,
            tasksError: new Error(
              "NOPERM User betterdb has no permissions to run the 'cluster|migration' command",
            ),
          };

          it('counts as answered without tasks and logs the refusal once', async () => {
            mockDiscoveryService.discoverNodes.mockResolvedValue(primaries);
            nodeClients({ abc123node1: noperm, def456node2: noperm, fff789node3: noperm });
            const warn = jest
              .spyOn((service as unknown as { logger: Logger }).logger, 'warn')
              .mockImplementation(() => undefined);

            await service.readSlotMigrations('conn-1');
            const report = await service.readSlotMigrations('conn-1');

            expect(report.migrations).toEqual([]);
            expect(report.complete).toBe(true);
            expect(report.jobsReadNodeIds).toHaveLength(3);
            expect(warn).toHaveBeenCalledTimes(1);
          });

          it('is not asked again by the watch for five minutes', async () => {
            mockDiscoveryService.discoverNodes.mockResolvedValue(primaries);
            const calls = nodeClients({ def456node2: noperm });
            jest
              .spyOn((service as unknown as { logger: Logger }).logger, 'warn')
              .mockImplementation(() => undefined);
            const watchRead = () =>
              service.readSlotMigrations('conn-1', { rememberNodesWithoutJobs: true });

            await watchRead();
            calls.length = 0;
            const report = await watchRead();

            expect(
              calls.filter((call) => call.startsWith('def456node2 CLUSTER MIGRATION')),
            ).toEqual([]);
            expect(report.complete).toBe(true);
          });
        });

        it('counts a server with neither command as answered, without jobs', async () => {
          mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
          nodeClients({
            def456node2: {
              jobsError: unknownJobs,
              tasksError: new Error("ERR unknown subcommand 'MIGRATION'. Try CLUSTER HELP."),
            },
          });

          const report = await service.readSlotMigrations('conn-1');

          expect(report.migrations).toEqual([]);
          expect(report.complete).toBe(true);
          expect(report.jobsReadNodeIds).toHaveLength(3);
        });

        it('is asked again on every read of the watch', async () => {
          mockDiscoveryService.discoverNodes.mockResolvedValue(primaries);
          const calls = nodeClients({
            abc123node1: { jobsError: unknownJobs, tasks: [job(migrate)] },
          });
          const watchRead = () =>
            service.readSlotMigrations('conn-1', { rememberNodesWithoutJobs: true });

          await watchRead();
          calls.length = 0;
          const report = await watchRead();

          expect(calls).toContain('abc123node1 CLUSTER MIGRATION STATUS ALL');
          expect(report.migrations).toEqual([expect.objectContaining({ jobName: TASK_ID })]);
        });

        it('is never asked of a node that lists jobs with GETSLOTMIGRATIONS', async () => {
          mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
          const calls = nodeClients({
            abc123node1: { jobs: [job(running)], tasks: [job(migrate)] },
          });

          await service.readSlotMigrations('conn-1');

          expect(calls.filter((call) => call.includes('MIGRATION STATUS'))).toEqual([]);
        });
      });
    });

    describe('checkSlotMigrations', () => {
      it('is complete when every primary answered both questions', async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
        nodeClients({});

        await expect(service.checkSlotMigrations('conn-1')).resolves.toEqual({
          migrations: [],
          complete: true,
        });
      });

      it('returns the migrations it found along with the verdict', async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
        nodeClients({
          abc123node1: {
            nodes: 'abc123node1 192.168.1.10:6379 myself,master - 0 0 1 connected 0-5460 [5461->-def456]\n',
          },
        });

        const check = await service.checkSlotMigrations('conn-1');

        expect(check.complete).toBe(true);
        expect(check.migrations).toEqual([expect.objectContaining({ slot: 5461 })]);
      });

      it.each([
        [
          'target',
          '[5461->-c0ffee99]',
          { sourceNodeId: 'abc123node1', targetNodeId: 'c0ffee99', targetAddress: '' },
        ],
        [
          'source',
          '[5461-<-c0ffee99]',
          { sourceNodeId: 'c0ffee99', sourceAddress: '', targetNodeId: 'abc123node1' },
        ],
      ])('keeps a legacy marker whose %s is not in the topology', async (_, marker, expected) => {
        const self = 'abc123node1 192.168.1.10:6379 myself,master - 0 0 1 connected 0-5460';
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
        nodeClients({ abc123node1: { nodes: `${self} ${marker}\n` } });

        const check = await service.checkSlotMigrations('conn-1');

        expect(check.migrations).toEqual([expect.objectContaining({ slot: 5461, ...expected })]);
      });

      it('counts a server without GETSLOTMIGRATIONS as answered', async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
        nodeClients({ def456node2: { jobsError: new Error("ERR unknown subcommand 'GETSLOTMIGRATIONS'") } });

        await expect(service.checkSlotMigrations()).resolves.toEqual({ migrations: [], complete: true });
      });

      it('is incomplete when a primary cannot list its migration jobs', async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
        nodeClients({ def456node2: { jobsError: new Error('LOADING Valkey is loading the dataset in memory') } });

        await expect(service.checkSlotMigrations()).resolves.toEqual({ migrations: [], complete: false });
      });

      it('is incomplete when a primary does not answer CLUSTER NODES', async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
        nodeClients({ fff789node3: { nodesError: new Error('ECONNRESET') } });

        await expect(service.checkSlotMigrations()).resolves.toEqual({ migrations: [], complete: false });
      });

      it('is incomplete when the topology lists no healthy primary to ask', async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce([]);

        await expect(service.checkSlotMigrations()).resolves.toEqual({
          migrations: [],
          complete: false,
        });
      });

      it('is incomplete when a primary cannot be dialed', async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
        nodeClients({});
        const dial = mockDiscoveryService.getNodeConnection.getMockImplementation()!;
        mockDiscoveryService.getNodeConnection.mockImplementation(async (nodeId: string) => {
          if (nodeId === 'def456node2') throw new Error('ECONNREFUSED');
          return dial(nodeId);
        });

        await expect(service.checkSlotMigrations()).resolves.toEqual({ migrations: [], complete: false });
      });

      it('is incomplete when a failed primary that still owns slots is not asked', async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce([
          primaries[0],
          { ...primaries[1], flags: ['master', 'fail'], state: 'failed' },
          primaries[2],
        ]);
        nodeClients({});

        await expect(service.checkSlotMigrations()).resolves.toEqual({ migrations: [], complete: false });
        expect(mockDiscoveryService.getNodeConnection).not.toHaveBeenCalledWith(
          'def456node2',
          undefined,
        );
      });

      it('still asks a primary its peers only suspect, and stays complete when it answers', async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce([
          primaries[0],
          { ...primaries[1], flags: ['master', 'fail?'], state: 'suspect' },
          primaries[2],
        ]);
        nodeClients({});

        await expect(service.checkSlotMigrations()).resolves.toEqual({ migrations: [], complete: true });
        expect(mockDiscoveryService.getNodeConnection).toHaveBeenCalledWith('def456node2', undefined);
      });

      it('stays complete when the failed primary it skips owns no slots', async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce([
          primaries[0],
          primaries[1],
          { ...primaries[2], flags: ['master', 'fail'], state: 'failed' },
        ]);
        nodeClients({});

        await expect(service.checkSlotMigrations()).resolves.toEqual({ migrations: [], complete: true });
      });

      it.each(['noaddr', 'fail?', 'handshake'])(
        'neither asks nor waits for a primary with no slots that is flagged %s',
        async (flag) => {
          mockDiscoveryService.discoverNodes.mockResolvedValueOnce([
            primaries[0],
            primaries[1],
            { ...primaries[2], flags: ['master', flag], state: 'suspect' },
          ]);
          nodeClients({});
          const dial = mockDiscoveryService.getNodeConnection.getMockImplementation()!;
          mockDiscoveryService.getNodeConnection.mockImplementation(async (nodeId: string) => {
            if (nodeId === 'fff789node3') throw new Error('ECONNREFUSED');
            return dial(nodeId);
          });

          await expect(service.checkSlotMigrations()).resolves.toEqual({ migrations: [], complete: true });
          expect(mockDiscoveryService.getNodeConnection).not.toHaveBeenCalledWith(
            'fff789node3',
            undefined,
          );
        },
      );

      it('still asks a healthy primary that owns no slots, and is incomplete when it cannot be dialed', async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
        nodeClients({});
        const dial = mockDiscoveryService.getNodeConnection.getMockImplementation()!;
        mockDiscoveryService.getNodeConnection.mockImplementation(async (nodeId: string) => {
          if (nodeId === 'fff789node3') throw new Error('ECONNREFUSED');
          return dial(nodeId);
        });

        await expect(service.checkSlotMigrations()).resolves.toEqual({ migrations: [], complete: false });
        expect(mockDiscoveryService.getNodeConnection).toHaveBeenCalledWith('fff789node3', undefined);
      });

      it('is incomplete when a suspect primary that owns slots cannot be dialed', async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce([
          primaries[0],
          { ...primaries[1], flags: ['master', 'noaddr'], state: 'suspect' },
          primaries[2],
        ]);
        nodeClients({});
        const dial = mockDiscoveryService.getNodeConnection.getMockImplementation()!;
        mockDiscoveryService.getNodeConnection.mockImplementation(async (nodeId: string) => {
          if (nodeId === 'def456node2') throw new Error('ECONNREFUSED');
          return dial(nodeId);
        });

        await expect(service.checkSlotMigrations()).resolves.toEqual({ migrations: [], complete: false });
      });

      it("is incomplete when no primary can be dialed and only the connection's own node answers", async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValue(primaries);
        mockDiscoveryService.getNodeConnection.mockRejectedValue(new Error('connect ETIMEDOUT'));
        const own = ownNodeClient(async (cmd: string, sub: string) =>
          cmd === 'CLUSTER' && sub === 'NODES'
            ? 'abc123node1 192.168.1.10:6379 myself,master - 0 0 1 connected 0-5460 [5461->-def456]\n'
            : [],
        );

        const check = await service.checkSlotMigrations('conn-1');

        expect(check.complete).toBe(false);
        expect(check.migrations).toEqual([expect.objectContaining({ slot: 5461 })]);
        expect(own.disconnect).not.toHaveBeenCalled();
        expect(mockDiscoveryService.releaseOwnNodeClient).not.toHaveBeenCalled();
      });

      it("is incomplete when no primary can be dialed and the connection's own node does not answer", async () => {
        jest.useFakeTimers();
        try {
          mockDiscoveryService.discoverNodes.mockResolvedValue(primaries);
          mockDiscoveryService.getNodeConnection.mockRejectedValue(new Error('connect ETIMEDOUT'));
          const own = ownNodeClient(() => new Promise(() => undefined));
          jest
            .spyOn((service as unknown as { logger: Logger }).logger, 'error')
            .mockImplementation(() => undefined);

          const pending = service.checkSlotMigrations('conn-1');
          await jest.advanceTimersByTimeAsync(4_999);
          expect(own.disconnect).not.toHaveBeenCalled();
          await jest.advanceTimersByTimeAsync(1);

          expect(own.disconnect).toHaveBeenCalledTimes(1);
          await expect(pending).resolves.toEqual({ migrations: [], complete: false });
        } finally {
          jest.useRealTimers();
        }
      });

      it("asks the connection's own node on a socket of its own, not on the shared client", async () => {
        mockDiscoveryService.discoverNodes.mockResolvedValue(primaries);
        mockDiscoveryService.getNodeConnection.mockRejectedValue(new Error('connect ETIMEDOUT'));
        const own = ownNodeClient(async (_cmd: string, sub: string) =>
          sub === 'NODES' ? ownNodes('abc123node1') : [],
        );
        mockClient.call.mockClear();

        await service.checkSlotMigrations('conn-1');

        expect(mockDiscoveryService.onOwnNodeClient).toHaveBeenCalledWith(
          'conn-1',
          5_000,
          expect.any(Function),
        );
        expect(own.call).toHaveBeenCalledWith('CLUSTER', 'NODES');
        expect(own.call).toHaveBeenCalledWith('CLUSTER', 'GETSLOTMIGRATIONS');
        expect(mockClient.call).not.toHaveBeenCalled();
      });

      it('is incomplete when the topology cannot be discovered', async () => {
        mockDiscoveryService.discoverNodes.mockRejectedValueOnce(new Error('Discovery failed'));

        await expect(service.checkSlotMigrations()).resolves.toEqual({ migrations: [], complete: false });
      });

      it('is incomplete when the topology read does not answer in time', async () => {
        jest.useFakeTimers();
        try {
          mockDiscoveryService.discoverNodes.mockReturnValueOnce(new Promise(() => undefined));
          jest
            .spyOn((service as unknown as { logger: Logger }).logger, 'error')
            .mockImplementation(() => undefined);
          const settled = jest.fn();

          const pending = service.checkSlotMigrations('conn-1').then((check) => {
            settled();
            return check;
          });
          await jest.advanceTimersByTimeAsync(4_999);
          expect(settled).not.toHaveBeenCalled();
          await jest.advanceTimersByTimeAsync(1);

          await expect(pending).resolves.toEqual({ migrations: [], complete: false });
        } finally {
          jest.useRealTimers();
        }
      });
    });

    it('keeps the MIGRATING view of a legacy move whichever node answers first', async () => {
      // Discovered target-first, so its IMPORTING marker is read first.
      mockDiscoveryService.discoverNodes.mockResolvedValueOnce([primaries[1], primaries[0], primaries[2]]);
      nodeClients({
        def456node2: { nodes: 'def456node2 192.168.1.11:6379 myself,master - 0 0 2 connected 5461-10922 [100-<-abc123]\n' },
        abc123node1: { nodes: 'abc123node1 192.168.1.10:6379 myself,master - 0 0 1 connected 0-5460 [100->-def456]\n' },
      });

      const migrations = await service.getSlotMigrations();

      expect(migrations).toEqual([expect.objectContaining({ slot: 100, state: 'migrating' })]);
    });

    it('logs a GETSLOTMIGRATIONS failure that is not a missing subcommand', async () => {
      mockDiscoveryService.discoverNodes.mockResolvedValueOnce(primaries);
      nodeClients({ abc123node1: { jobsError: new Error('NOPERM this user has no permissions') } });
      const warn = jest.spyOn((service as unknown as { logger: Logger }).logger, 'warn').mockImplementation(() => undefined);

      await service.getSlotMigrations();

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('NOPERM'));
    });

    it("reads the connection's own node when no primary can be reached directly, and warns once", async () => {
      mockDiscoveryService.discoverNodes.mockResolvedValue(primaries);
      mockDiscoveryService.getNodeConnection.mockRejectedValue(new Error('connect ETIMEDOUT'));
      ownNodeClient(async (cmd: string, sub: string) =>
        cmd === 'CLUSTER' && sub === 'NODES'
          ? 'abc123node1 192.168.1.10:6379 myself,master - 0 0 1 connected 0-5460 [5461->-def456]\n'
          : null,
      );
      const warn = jest.spyOn((service as unknown as { logger: Logger }).logger, 'warn').mockImplementation(() => undefined);

      const migrations = await service.getSlotMigrations('conn-1');
      await service.getSlotMigrations('conn-1');

      expect(migrations).toEqual([
        expect.objectContaining({ slot: 5461, sourceNodeId: 'abc123node1', targetNodeId: 'def456node2', state: 'migrating' }),
      ]);
      expect(mockDiscoveryService.onOwnNodeClient).toHaveBeenCalledWith(
        'conn-1',
        5_000,
        expect.any(Function),
      );
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it("reads atomic migration jobs through the connection's own node when no primary can be reached directly", async () => {
      mockDiscoveryService.discoverNodes.mockResolvedValue(primaries);
      mockDiscoveryService.getNodeConnection.mockRejectedValue(new Error('connect ETIMEDOUT'));
      ownNodeClient(async (cmd: string, sub: string) => {
        if (cmd !== 'CLUSTER') return null;
        if (sub === 'NODES') return 'abc123node1 192.168.1.10:6379 myself,master - 0 0 1 connected 0-5460\n';
        if (sub === 'GETSLOTMIGRATIONS') {
          return [[
            'name', 'job-1', 'operation', 'EXPORT', 'slot_ranges', '0-1365',
            'target_node', 'fff789node3', 'source_node', 'abc123node1', 'state', 'snapshotting',
          ]];
        }
        return null;
      });

      const migrations = await service.getSlotMigrations('conn-1');

      expect(migrations).toEqual([
        expect.objectContaining({ slotRange: '0-1365', sourceNodeId: 'abc123node1', targetNodeId: 'fff789node3', state: 'migrating' }),
      ]);
    });

    it("stops waiting for the connection's own node when it does not answer", async () => {
      jest.useFakeTimers();
      try {
        mockDiscoveryService.discoverNodes.mockResolvedValue(primaries);
        mockDiscoveryService.getNodeConnection.mockRejectedValue(new Error('connect ETIMEDOUT'));
        ownNodeClient(() => new Promise(() => undefined));
        jest.spyOn((service as unknown as { logger: Logger }).logger, 'error').mockImplementation(() => undefined);

        let settled = false;
        const pending = service.getSlotMigrations('conn-1').finally(() => {
          settled = true;
        });
        await jest.advanceTimersByTimeAsync(5_000);

        expect(settled).toBe(true);
        await expect(pending).resolves.toEqual([]);
      } finally {
        jest.useRealTimers();
      }
    });

    it('should handle errors gracefully', async () => {
      mockDiscoveryService.discoverNodes.mockRejectedValueOnce(new Error('Connection failed'));

      const migrations = await service.getSlotMigrations();

      expect(migrations).toEqual([]);
    });
  });

  describe('usesClusterWideSlotStats', () => {
    const memberOf = (seedId: string) => ({ seedId, nodeId: 'n', origin: 'auto', source: 'cluster' });

    it('is false for a node registered under a seed', async () => {
      mockConnectionRegistry.getConfig.mockReturnValue({ id: 'child', membership: memberOf('seed') });
      await expect(service.usesClusterWideSlotStats('child')).resolves.toBe(false);
    });

    it('is true for a seed with active members, without asking discovery', async () => {
      mockConnectionRegistry.getConfig.mockReturnValue({ id: 'seed' });
      mockConnectionRegistry.listMembers.mockReturnValue([{ id: 'child', membership: memberOf('seed') }]);
      await expect(service.usesClusterWideSlotStats('seed')).resolves.toBe(true);
      expect(mockDiscoveryService.discoverNodes).not.toHaveBeenCalled();
    });

    it('is true for the only registered connection of a cluster', async () => {
      mockConnectionRegistry.findConfigByHostPort.mockImplementation((host: string) =>
        host === '192.168.1.10' ? { id: 'test-connection' } : null,
      );
      await expect(service.usesClusterWideSlotStats()).resolves.toBe(true);
      expect(mockDiscoveryService.discoverNodes).toHaveBeenCalledWith('test-connection');
    });

    it('is false for each of several cluster nodes registered one by one', async () => {
      mockConnectionRegistry.findConfigByHostPort.mockImplementation((host: string) =>
        host === '192.168.1.10' ? { id: 'node-a' } : { id: 'node-b' },
      );
      await expect(service.usesClusterWideSlotStats('node-a')).resolves.toBe(false);
      await expect(service.usesClusterWideSlotStats('node-b')).resolves.toBe(false);
    });

    it('matches another registered node by the hostname it announces', async () => {
      mockDiscoveryService.discoverNodes.mockResolvedValue([
        { ...mockNodes[0], flags: ['myself', 'master'] },
        { ...mockNodes[1], hostname: 'node-2.example', flags: ['slave'] },
      ]);
      mockConnectionRegistry.findConfigByHostPort.mockImplementation((host: string) =>
        host === 'node-2.example' ? { id: 'node-b' } : null,
      );
      await expect(service.usesClusterWideSlotStats('node-a')).resolves.toBe(false);
    });

    it('counts an active member of a registered seed as covered by that seed', () => {
      mockConnectionRegistry.getConfig.mockImplementation((id: string) =>
        id === 'seed' ? { id: 'seed' } : { id, membership: id === 'retired' ? { ...memberOf('seed'), retiredAt: 1 } : memberOf('seed') },
      );
      expect(service.coveredBySeed('child')).toBe(true);
      expect(service.coveredBySeed('retired')).toBe(false);
      expect(service.coveredBySeed('seed')).toBe(false);
    });

    it('does not decide when discovery fails', async () => {
      mockDiscoveryService.discoverNodes.mockRejectedValue(new Error('down'));
      await expect(service.usesClusterWideSlotStats('node-a')).resolves.toBeNull();
    });
  });

  describe('getClusterSlotStats', () => {
    it('merges the slots of every primary and keeps the overall top N', async () => {
      mockDiscoveryService.discoverNodes.mockResolvedValueOnce([
        { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [[0, 8191]] },
        { id: 'r1', address: '10.0.0.2:6379', role: 'replica', state: 'healthy', slots: [] },
        { id: 'p2', address: '10.0.0.3:6379', role: 'master', state: 'healthy', slots: [[8192, 16383]] },
        { id: 'ghost', address: '10.0.0.4:6379', role: 'master', state: 'failed', slots: [[0, 100]] },
      ]);
      const replies: Record<string, unknown> = {
        // p2 still reports slot 2 it just handed over; p1 owns it.
        p1: [[1, ['key-count', 50]], [2, ['key-count', 5]]],
        p2: [[9000, ['key-count', 70]], [9001, ['key-count', 1]], [2, ['key-count', 999]]],
      };
      const calls: unknown[][] = [];
      mockDiscoveryService.getNodeConnection.mockImplementation(async (nodeId: string) => ({
        call: jest.fn(async (...args: unknown[]) => {
          calls.push([nodeId, ...args]);
          return replies[nodeId];
        }),
      }));

      const result = await service.getClusterSlotStatsResult('key-count', 3, 'conn-1');

      expect(Object.keys(result.stats).sort()).toEqual(['1', '2', '9000']);
      expect(result.stats['2'].key_count).toBe(5);
      expect(calls).toEqual(
        expect.arrayContaining([
          ['p1', 'CLUSTER', 'SLOT-STATS', 'SLOTSRANGE', 0, 8191],
          ['p2', 'CLUSTER', 'SLOT-STATS', 'SLOTSRANGE', 8192, 16383],
        ]),
      );
      expect(calls).toHaveLength(2);
      // The unhealthy owner is reported, so its slots count as missing rather than gone.
      expect(result.failedNodes).toEqual(['10.0.0.4:6379']);
      expect(result.failedSlotRanges).toEqual([[0, 100]]);
    });

    it('still asks a primary its peers only suspect, and does not report it as failed', async () => {
      mockDiscoveryService.discoverNodes.mockResolvedValueOnce([
        { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [[0, 8191]] },
        { id: 'p2', address: '10.0.0.3:6379', role: 'master', state: 'suspect', slots: [[8192, 16383]] },
      ]);
      const replies: Record<string, unknown> = {
        p1: [[1, ['key-count', 50]]],
        p2: [[9000, ['key-count', 70]]],
      };
      mockDiscoveryService.getNodeConnection.mockImplementation(async (nodeId: string) => ({
        call: jest.fn(async () => replies[nodeId]),
      }));

      const result = await service.getClusterSlotStatsResult('key-count', 3, 'conn-1');

      expect(Object.keys(result.stats).sort()).toEqual(['1', '9000']);
      expect(result.failedNodes).toEqual([]);
      expect(result.failedSlotRanges).toEqual([]);
    });

    it('returns every owned slot of each primary that answered in full, whatever the limit', async () => {
      mockDiscoveryService.discoverNodes.mockResolvedValueOnce([
        { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [[1, 2]] },
        { id: 'p2', address: '10.0.0.3:6379', role: 'master', state: 'healthy', slots: [[9000, 9000]] },
      ]);
      const replies: Record<string, unknown> = {
        p1: [[1, ['key-count', 50]], [2, ['key-count', 5]]],
        p2: [[9000, ['key-count', 70]], [2, ['key-count', 999]]],
      };
      mockDiscoveryService.getNodeConnection.mockImplementation(async (nodeId: string) => ({
        call: jest.fn(async () => replies[nodeId]),
      }));

      const result = await service.getClusterSlotStatsResult('key-count', 1, 'conn-1');

      expect(Object.keys(result.stats)).toEqual(['9000']);
      expect(result.nodeStats).toEqual([
        { nodeId: 'p1', address: '10.0.0.1:6379', stats: { '1': { key_count: 50 }, '2': { key_count: 5 } } },
        { nodeId: 'p2', address: '10.0.0.3:6379', stats: { '9000': { key_count: 70 } } },
      ]);
    });

    it('gives the per-node stats the client address, without the cluster bus port', async () => {
      mockDiscoveryService.discoverNodes.mockResolvedValueOnce([
        { id: 'p1', address: '10.0.0.1:6379@16379', role: 'master', state: 'healthy', slots: [[7, 7]] },
      ]);
      mockDiscoveryService.getNodeConnection.mockResolvedValue({
        call: jest.fn(async () => [[7, ['key-count', 3]]]),
      });

      const result = await service.getClusterSlotStatsResult('key-count', 10, 'conn-1');

      expect(result.nodeStats).toEqual([
        { nodeId: 'p1', address: '10.0.0.1:6379', stats: { '7': { key_count: 3 } } },
      ]);
    });

    it('forgets the cached topology and gives no per-node stats when a primary answers for fewer slots than it was asked for', async () => {
      mockDiscoveryService.discoverNodes.mockResolvedValueOnce([
        { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [[0, 1], [5, 5]] },
        { id: 'p2', address: '10.0.0.3:6379', role: 'master', state: 'healthy', slots: [[9, 9]] },
      ]);
      const replies: Record<string, Record<number, unknown>> = {
        p1: { 0: [[0, ['key-count', 1]], [1, ['key-count', 1]]], 5: [] },
        p2: { 9: [[9, ['key-count', 1]]] },
      };
      mockDiscoveryService.getNodeConnection.mockImplementation(async (nodeId: string) => ({
        call: jest.fn(async (_c: string, _s: string, _r: string, start: number) => replies[nodeId][start]),
      }));

      const result = await service.getClusterSlotStatsResult('key-count', 10, 'conn-1');

      expect(mockDiscoveryService.forgetTopology).toHaveBeenCalledTimes(1);
      expect(mockDiscoveryService.forgetTopology).toHaveBeenCalledWith('conn-1');
      expect(result.failedNodes).toEqual([]);
      expect(Object.keys(result.stats).sort()).toEqual(['0', '1', '9']);
      expect(result.nodeStats).toBeUndefined();
    });

    it('gives no per-node stats when the topology lists no primary that owns slots', async () => {
      mockDiscoveryService.discoverNodes.mockResolvedValueOnce([
        { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [] },
      ]);

      const result = await service.getClusterSlotStatsResult('key-count', 10, 'conn-1');

      expect(result.failedNodes).toEqual([]);
      expect(result.nodeStats).toBeUndefined();
    });

    it('keeps the cached topology while every primary answers for all its slots', async () => {
      mockDiscoveryService.discoverNodes.mockResolvedValueOnce([
        { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [[0, 1], [5, 5]] },
      ]);
      const replies: Record<number, unknown> = {
        0: [[0, ['key-count', 1]], [1, ['key-count', 0]]],
        5: [[5, ['key-count', 0]], [6, ['key-count', 4]]],
      };
      mockDiscoveryService.getNodeConnection.mockResolvedValue({
        call: jest.fn(async (_c: string, _s: string, _r: string, start: number) => replies[start]),
      });

      await service.getClusterSlotStatsResult('key-count', 10, 'conn-1');

      expect(mockDiscoveryService.forgetTopology).not.toHaveBeenCalled();
    });

    it('keeps the cached topology when a range could not be read', async () => {
      mockDiscoveryService.discoverNodes.mockResolvedValueOnce([
        { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [[0, 0], [5, 5]] },
      ]);
      mockDiscoveryService.getNodeConnection.mockResolvedValue({
        call: jest.fn(async (_c: string, _s: string, _r: string, start: number) => {
          if (start === 5) throw new Error('boom');
          return [[0, ['key-count', 1]]];
        }),
      });

      await service.getClusterSlotStatsResult('key-count', 10, 'conn-1');

      expect(mockDiscoveryService.forgetTopology).not.toHaveBeenCalled();
    });

    it('leaves a primary with an unread range out of the per-node stats', async () => {
      mockDiscoveryService.discoverNodes.mockResolvedValueOnce([
        { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [[0, 99], [200, 299]] },
        { id: 'p2', address: '10.0.0.3:6379', role: 'master', state: 'healthy', slots: [[300, 300]] },
      ]);
      mockDiscoveryService.getNodeConnection.mockImplementation(async (nodeId: string) => ({
        call: jest.fn(async (_c: string, _s: string, _r: string, start: number) => {
          if (start === 200) throw new Error('boom');
          return nodeId === 'p1' ? [[1, ['key-count', 50]]] : [[300, ['key-count', 7]]];
        }),
      }));

      const result = await service.getClusterSlotStatsResult('key-count', 10);

      expect(result.nodeStats?.map((node) => node.nodeId)).toEqual(['p2']);
    });

    it('does not let a slot a primary is handing off push out the slots it owns', async () => {
      mockDiscoveryService.discoverNodes.mockResolvedValueOnce([
        { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [[0, 99], [200, 299]] },
      ]);
      const byRange: Record<string, unknown> = {
        // Slot 150 was handed off but is still reported, at the top of the ranking.
        '0': [[1, ['key-count', 50]], [150, ['key-count', 999]]],
        '200': [[201, ['key-count', 40]]],
      };
      mockDiscoveryService.getNodeConnection.mockResolvedValue({
        call: jest.fn(async (_c: string, _s: string, _r: string, start: number) => byRange[String(start)]),
      });

      const stats = await service.getClusterSlotStats('key-count', 2);

      expect(Object.keys(stats).sort()).toEqual(['1', '201']);
    });

    it('keeps the ranges a primary answered and reports only the range that failed', async () => {
      mockDiscoveryService.discoverNodes.mockResolvedValueOnce([
        { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [[0, 99], [200, 299]] },
      ]);
      mockDiscoveryService.getNodeConnection.mockResolvedValue({
        call: jest.fn(async (_c: string, _s: string, _r: string, start: number) => {
          if (start === 200) throw new Error('boom');
          return [[1, ['key-count', 50]]];
        }),
      });

      const result = await service.getClusterSlotStatsResult('key-count', 10);

      expect(Object.keys(result.stats)).toEqual(['1']);
      expect(result.failedNodes).toEqual(['10.0.0.1:6379']);
      expect(result.failedSlotRanges).toEqual([[200, 299]]);
    });

    it('keeps the ranges a primary answered before its deadline, even within a late batch', async () => {
      jest.useFakeTimers();
      try {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce([
          { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [[0, 0], [2, 2], [4, 4]] },
        ]);
        mockDiscoveryService.getNodeConnection.mockResolvedValue({
          call: jest.fn((_c: string, _s: string, _r: string, start: number) =>
            start === 2 ? new Promise(() => undefined) : Promise.resolve([[start, ['key-count', 1]]]),
          ),
        });

        const pending = service.getClusterSlotStatsResult('key-count', 100);
        await jest.advanceTimersByTimeAsync(5_000);
        const result = await pending;

        expect(Object.keys(result.stats).sort()).toEqual(['0', '4']);
        expect(result.failedSlotRanges).toEqual([[2, 2]]);
      } finally {
        jest.useRealTimers();
      }
    });

    it('keeps the batches a primary finished before its deadline', async () => {
      jest.useFakeTimers();
      try {
        const slots = Array.from({ length: 17 }, (_, i): [number, number] => [i * 2, i * 2]);
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce([
          { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots },
        ]);
        mockDiscoveryService.getNodeConnection.mockResolvedValue({
          call: jest.fn((_c: string, _s: string, _r: string, start: number) =>
            start === 32 ? new Promise(() => undefined) : Promise.resolve([[start, ['key-count', 1]]]),
          ),
        });

        const pending = service.getClusterSlotStatsResult('key-count', 100);
        await jest.advanceTimersByTimeAsync(5_000);
        const result = await pending;

        expect(Object.keys(result.stats)).toHaveLength(16);
        expect(result.failedNodes).toEqual(['10.0.0.1:6379']);
        expect(result.failedSlotRanges).toEqual([[32, 32]]);
      } finally {
        jest.useRealTimers();
      }
    });

    it('reports a primary that does not answer in time and returns the others', async () => {
      jest.useFakeTimers();
      try {
        mockDiscoveryService.discoverNodes.mockResolvedValueOnce([
          { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [[0, 8191]] },
          { id: 'p2', address: '10.0.0.3:6379', role: 'master', state: 'healthy', slots: [[8192, 16383]] },
        ]);
        mockDiscoveryService.getNodeConnection.mockImplementation(async (nodeId: string) => ({
          call: nodeId === 'p1'
            ? jest.fn().mockResolvedValue([[1, ['key-count', 50]]])
            : jest.fn(() => new Promise(() => undefined)),
        }));

        const pending = service.getClusterSlotStatsResult('key-count', 10);
        await jest.advanceTimersByTimeAsync(5_000);
        const result = await pending;

        expect(Object.keys(result.stats)).toEqual(['1']);
        expect(result.failedNodes).toEqual(['10.0.0.3:6379']);
        expect(result.failedSlotRanges).toEqual([[8192, 16383]]);
      } finally {
        jest.useRealTimers();
      }
    });

    it('drops the client of a primary that did not answer, so the next call reconnects', async () => {
      jest.useFakeTimers();
      try {
        mockDiscoveryService.discoverNodes.mockResolvedValue([
          { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [[0, 8191]] },
          { id: 'p2', address: '10.0.0.3:6379', role: 'master', state: 'healthy', slots: [[8192, 16383]] },
        ]);
        const stuckClient = { call: jest.fn(() => new Promise(() => undefined)) };
        const freshClient = { call: jest.fn().mockResolvedValue([[8192, ['key-count', 7]]]) };
        let p2Client: { call: jest.Mock } = stuckClient;
        mockDiscoveryService.getNodeConnection.mockImplementation(async (nodeId: string) =>
          nodeId === 'p1' ? { call: jest.fn().mockResolvedValue([[1, ['key-count', 50]]]) } : p2Client,
        );
        mockDiscoveryService.evictNodeClient.mockImplementation(() => {
          p2Client = freshClient;
        });

        const first = service.getClusterSlotStatsResult('key-count', 10);
        await jest.advanceTimersByTimeAsync(5_000);
        expect((await first).failedNodes).toEqual(['10.0.0.3:6379']);
        expect(mockDiscoveryService.evictNodeClient).toHaveBeenCalledWith(stuckClient);

        // The stall cleared with the eviction: the next call asks the primary again.
        const second = await service.getClusterSlotStatsResult('key-count', 10);
        expect(freshClient.call).toHaveBeenCalledTimes(1);
        expect(second.failedNodes).toEqual([]);
        expect(Object.keys(second.stats).sort()).toEqual(['1', '8192']);
      } finally {
        jest.useRealTimers();
      }
    });

    it('keeps a primary out while it has not even handed over a client', async () => {
      jest.useFakeTimers();
      try {
        mockDiscoveryService.discoverNodes.mockResolvedValue([
          { id: 'p1', address: '10.0.0.1:6379', flags: ['master'], role: 'master', state: 'healthy', slots: [[0, 16383]] },
        ]);
        mockDiscoveryService.getNodeConnection.mockImplementation(() => new Promise(() => undefined));

        const first = service.getSlotMigrations();
        await jest.advanceTimersByTimeAsync(5_000);
        await first;
        await service.getSlotMigrations();

        expect(mockDiscoveryService.getNodeConnection).toHaveBeenCalledTimes(1);
        expect(mockDiscoveryService.evictNodeClient).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it('does not send commands to a client that arrives after the deadline', async () => {
      jest.useFakeTimers();
      try {
        mockDiscoveryService.discoverNodes.mockResolvedValue([
          { id: 'p1', address: '10.0.0.1:6379', flags: ['master'], role: 'master', state: 'healthy', slots: [[0, 16383]] },
        ]);
        const late = { call: jest.fn() };
        mockDiscoveryService.getNodeConnection.mockImplementation(
          () => new Promise((resolve) => setTimeout(() => resolve(late), 7_000)),
        );

        const first = service.getSlotMigrations();
        await jest.advanceTimersByTimeAsync(5_000);
        await first;
        await jest.advanceTimersByTimeAsync(2_000);

        expect(late.call).not.toHaveBeenCalled();
        // The late client is the shared pool client and has no command from
        // this call, so it stays connected. The stall clears when the connect
        // settles, and the next call asks the node again.
        expect(mockDiscoveryService.evictNodeClient).not.toHaveBeenCalled();
        mockDiscoveryService.getNodeConnection.mockResolvedValue({ call: jest.fn().mockResolvedValue('') });
        await service.getSlotMigrations();
        expect(mockDiscoveryService.getNodeConnection).toHaveBeenCalledTimes(2);
      } finally {
        jest.useRealTimers();
      }
    });

    it('falls back to the connection\'s own node when no primary can be reached directly', async () => {
      // Behind an SSH tunnel the announced addresses are unreachable.
      mockDiscoveryService.discoverNodes.mockResolvedValue([
        { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [[0, 8191]], flags: ['myself', 'master'] },
        { id: 'p2', address: '10.0.0.3:6379', role: 'master', state: 'healthy', slots: [[8192, 16383]], flags: ['master'] },
      ]);
      mockDiscoveryService.getNodeConnection.mockRejectedValue(new Error('connect ETIMEDOUT'));
      const getClusterSlotStats = jest.fn().mockResolvedValue({ '1': { key_count: 50 } });
      mockConnectionRegistry.get.mockReturnValue({ getClient: jest.fn(), getClusterSlotStats });

      const result = await service.getClusterSlotStatsResult('cpu-usec', 10, 'conn-1');

      expect(getClusterSlotStats).toHaveBeenCalledWith('cpu-usec', 10);
      expect(mockConnectionRegistry.get).toHaveBeenCalledWith('conn-1');
      expect(result.stats).toEqual({ '1': { key_count: 50 } });
      expect(result.failedNodes).toEqual(['10.0.0.3:6379']);
      expect(result.failedSlotRanges).toEqual([[8192, 16383]]);
      expect(result.nodeStats).toBeUndefined();
    });

    it('fails with the connection\'s own error when neither a primary nor the connection answered', async () => {
      mockDiscoveryService.discoverNodes.mockResolvedValue([
        { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [[0, 16383]] },
      ]);
      mockDiscoveryService.getNodeConnection.mockResolvedValue({ call: jest.fn().mockRejectedValue(new Error('boom')) });
      mockConnectionRegistry.get.mockReturnValue({
        getClient: jest.fn(),
        getClusterSlotStats: jest.fn().mockRejectedValue(new Error('CLUSTER SLOT-STATS not supported')),
      });

      await expect(service.getClusterSlotStats('key-count', 10)).rejects.toThrow('not supported');
    });

    it('does not drop the socket of a primary that missed a deadline the caller cut short', async () => {
      mockDiscoveryService.discoverNodes.mockResolvedValue([
        { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [[0, 16383]] },
      ]);
      const slow = { call: jest.fn(() => new Promise(() => undefined)) };
      mockDiscoveryService.getNodeConnection.mockResolvedValue(slow);
      mockConnectionRegistry.get.mockReturnValue({ getClient: jest.fn(), getClusterSlotStats: jest.fn().mockResolvedValue({}) });

      await service.getClusterSlotStatsResult('key-count', 10, 'conn-1', 40);

      expect(mockDiscoveryService.evictNodeClient).not.toHaveBeenCalled();
      // Its commands are still queued, so the next call does not stack more.
      await service.getClusterSlotStatsResult('key-count', 10, 'conn-1', 40);
      expect(slow.call).toHaveBeenCalledTimes(1);
    });

    it('drops a silent primary that used up the budget a Prometheus pass actually passed', async () => {
      jest.useFakeTimers();
      try {
        mockDiscoveryService.discoverNodes.mockResolvedValue([
          { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [[0, 16383]] },
        ]);
        const silent = { call: jest.fn(() => new Promise(() => undefined)) };
        mockDiscoveryService.getNodeConnection.mockResolvedValue(silent);
        mockConnectionRegistry.get.mockReturnValue({
          getClient: jest.fn(),
          getClusterSlotStats: jest.fn().mockResolvedValue({}),
        });

        // A 5s pass that spent half a second before the fan-out.
        const pending = service.getClusterSlotStatsResult('key-count', 10, 'conn-1', 4_500, 5_000);
        await jest.advanceTimersByTimeAsync(4_500);
        await pending;

        expect(mockDiscoveryService.evictNodeClient).toHaveBeenCalledWith(silent);
      } finally {
        jest.useRealTimers();
      }
    });

    it('neither drops nor backs off a primary that missed the tail of a Prometheus pass', async () => {
      jest.useFakeTimers();
      try {
        mockDiscoveryService.discoverNodes.mockResolvedValue([
          { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [[0, 16383]] },
          { id: 'p2', address: '10.0.0.2:6379', role: 'master', state: 'healthy', slots: [[0, 0]] },
        ]);
        const slow = { call: jest.fn(() => new Promise(() => undefined)) };
        mockDiscoveryService.getNodeConnection.mockImplementation((nodeId: string) =>
          nodeId === 'p1' ? Promise.resolve(slow) : new Promise(() => undefined),
        );
        mockConnectionRegistry.get.mockReturnValue({ getClient: jest.fn(), getClusterSlotStats: jest.fn().mockResolvedValue({}) });

        // 1.2s left of a 5s pass: each node gets 900ms, short of a real attempt.
        const first = service.getClusterSlotStatsResult('key-count', 10, 'conn-1', 1_200, 5_000);
        await jest.advanceTimersByTimeAsync(1_200);
        await first;

        expect(mockDiscoveryService.evictNodeClient).not.toHaveBeenCalled();
        mockDiscoveryService.getNodeConnection.mockResolvedValue({ call: jest.fn().mockResolvedValue([[0, ['key-count', 5]]]) });
        const second = await service.getClusterSlotStatsResult('key-count', 10, 'conn-1', 1_200, 5_000);
        // p2's connect was cut short, so it is asked again instead of skipped for 30s.
        const p2Connects = mockDiscoveryService.getNodeConnection.mock.calls.filter(([nodeId]) => nodeId === 'p2');
        expect(p2Connects).toHaveLength(2);
        expect(second.failedNodes).not.toContain('10.0.0.2:6379');
      } finally {
        jest.useRealTimers();
      }
    });

    it('drops a primary a short budget left stalled once a couple of full attempts have passed', async () => {
      jest.useFakeTimers();
      try {
        mockDiscoveryService.discoverNodes.mockResolvedValue([
          { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [[0, 16383]] },
        ]);
        const silent = { call: jest.fn(() => new Promise(() => undefined)) };
        const fresh = { call: jest.fn().mockResolvedValue([[0, ['key-count', 5]]]) };
        let client = silent;
        mockDiscoveryService.getNodeConnection.mockImplementation(async () => client);
        mockDiscoveryService.evictNodeClient.mockImplementation(() => {
          client = fresh;
        });
        mockConnectionRegistry.get.mockReturnValue({
          getClient: jest.fn(),
          getClusterSlotStats: jest.fn().mockResolvedValue({}),
        });

        const first = service.getClusterSlotStatsResult('key-count', 10, 'conn-1', 1_200, 5_000);
        await jest.advanceTimersByTimeAsync(1_200);
        await first;
        expect(mockDiscoveryService.evictNodeClient).not.toHaveBeenCalled();

        // Still inside the hold: a full-budget caller is turned away rather than stacking more commands.
        const connects = mockDiscoveryService.getNodeConnection.mock.calls.length;
        await service.getClusterSlotStatsResult('key-count', 10, 'conn-1');
        expect(mockDiscoveryService.getNodeConnection).toHaveBeenCalledTimes(connects);
        expect(silent.call).toHaveBeenCalledTimes(1);

        await jest.advanceTimersByTimeAsync(10_000);
        const again = await service.getClusterSlotStatsResult('key-count', 10, 'conn-1');
        expect(mockDiscoveryService.evictNodeClient).toHaveBeenCalledWith(silent);
        expect(fresh.call).toHaveBeenCalledTimes(1);
        expect(again.failedNodes).toEqual([]);
      } finally {
        jest.useRealTimers();
      }
    });

    it('counts a slow discovery against the budget', async () => {
      jest.useFakeTimers();
      try {
        mockDiscoveryService.discoverNodes.mockImplementation(
          () =>
            new Promise((resolve) =>
              setTimeout(
                () => resolve([{ id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [[0, 16383]] }]),
                3_000,
              ),
            ),
        );
        mockDiscoveryService.getNodeConnection.mockResolvedValue({ call: jest.fn(() => new Promise(() => undefined)) });
        mockConnectionRegistry.get.mockReturnValue({ getClient: jest.fn(), getClusterSlotStats: jest.fn().mockResolvedValue({}) });

        let settled = false;
        const pending = service.getClusterSlotStatsResult('key-count', 10, 'conn-1', 5_000).finally(() => {
          settled = true;
        });
        await jest.advanceTimersByTimeAsync(5_000);

        expect(settled).toBe(true);
        await expect(pending).resolves.toEqual(expect.objectContaining({ failedNodes: ['10.0.0.1:6379'] }));
      } finally {
        jest.useRealTimers();
      }
    });

    it('backs off a primary that cannot be reached within the budget a Prometheus pass passed', async () => {
      jest.useFakeTimers();
      try {
        mockDiscoveryService.discoverNodes.mockResolvedValue([
          { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [[0, 16383]] },
        ]);
        mockDiscoveryService.getNodeConnection.mockImplementation(() => new Promise(() => undefined));
        mockConnectionRegistry.get.mockReturnValue({ getClient: jest.fn(), getClusterSlotStats: jest.fn().mockResolvedValue({}) });

        const first = service.getClusterSlotStatsResult('key-count', 10, 'conn-1', 4_500, 5_000);
        await jest.advanceTimersByTimeAsync(4_500);
        await first;
        mockDiscoveryService.getNodeConnection.mockResolvedValue({ call: jest.fn().mockResolvedValue([[1, ['key-count', 5]]]) });
        const second = await service.getClusterSlotStatsResult('key-count', 10, 'conn-1', 4_500, 5_000);

        expect(mockDiscoveryService.getNodeConnection).toHaveBeenCalledTimes(1);
        expect(second.failedNodes).toEqual(['10.0.0.1:6379']);
      } finally {
        jest.useRealTimers();
      }
    });

    it('does not back off a primary whose connect was cut off by a shortened budget', async () => {
      mockDiscoveryService.discoverNodes.mockResolvedValue([
        { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [[0, 16383]] },
      ]);
      mockDiscoveryService.getNodeConnection.mockImplementationOnce(() => new Promise(() => undefined));
      mockConnectionRegistry.get.mockReturnValue({ getClient: jest.fn(), getClusterSlotStats: jest.fn().mockResolvedValue({}) });

      await service.getClusterSlotStatsResult('key-count', 10, 'conn-1', 40);
      mockDiscoveryService.getNodeConnection.mockResolvedValue({ call: jest.fn().mockResolvedValue([[1, ['key-count', 5]]]) });
      const result = await service.getClusterSlotStatsResult('key-count', 10, 'conn-1', 40);

      expect(mockDiscoveryService.getNodeConnection).toHaveBeenCalledTimes(2);
      expect(result.failedNodes).toEqual([]);
    });

    it('combines the top slots by key count and by CPU from one read per range', async () => {
      mockDiscoveryService.discoverNodes.mockResolvedValue([
        { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [[0, 8191]] },
        { id: 'p2', address: '10.0.0.3:6379', role: 'master', state: 'healthy', slots: [[8192, 16383]] },
      ]);
      const replies: Record<string, unknown> = {
        p1: [[1, ['key-count', 50, 'cpu-usec', 10]], [2, ['key-count', 5, 'cpu-usec', 900]]],
        p2: [[9000, ['key-count', 70, 'cpu-usec', 20]]],
      };
      let reads = 0;
      mockDiscoveryService.getNodeConnection.mockImplementation(async (nodeId: string) => ({
        call: jest.fn(async () => {
          reads++;
          return replies[nodeId];
        }),
      }));

      const result = await service.getClusterSlotStatsResult(['key-count', 'cpu-usec'], 1, 'conn-1');

      // The biggest slot (9000) and the busiest one (2), each from its own ranking.
      expect(Object.keys(result.stats).sort()).toEqual(['2', '9000']);
      expect(reads).toBe(2);
    });

    it('skips the CPU ranking of a combined request while no primary reports CPU', async () => {
      mockDiscoveryService.discoverNodes.mockResolvedValue([
        { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [[0, 16383]] },
      ]);
      mockDiscoveryService.getNodeConnection.mockResolvedValue({
        call: jest.fn().mockResolvedValue([[1, ['key-count', 5]], [2, ['key-count', 9]]]),
      });

      const result = await service.getClusterSlotStatsResult(['key-count', 'cpu-usec'], 1, 'conn-1');

      expect(Object.keys(result.stats)).toEqual(['2']);
    });

    it('ranks the fallback node by key count for a combined request', async () => {
      mockDiscoveryService.discoverNodes.mockResolvedValue([
        { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [[0, 16383]], flags: ['myself', 'master'] },
      ]);
      mockDiscoveryService.getNodeConnection.mockRejectedValue(new Error('connect ETIMEDOUT'));
      const getClusterSlotStats = jest.fn().mockResolvedValue({
        '1': { key_count: 50, cpu_usec: 1 },
        '2': { key_count: 5, cpu_usec: 900 },
      });
      mockConnectionRegistry.get.mockReturnValue({ getClient: jest.fn(), getClusterSlotStats });

      const result = await service.getClusterSlotStatsResult(['key-count', 'cpu-usec'], 1, 'conn-1');

      expect(getClusterSlotStats).toHaveBeenCalledWith('key-count', 1);
      expect(Object.keys(result.stats).sort()).toEqual(['1', '2']);
    });

    it('rejects ordering by cpu-usec while no primary reports it', async () => {
      // cluster-slot-stats-enabled no: replies carry key-count only.
      mockDiscoveryService.discoverNodes.mockResolvedValue([
        { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [[0, 16383]] },
      ]);
      mockDiscoveryService.getNodeConnection.mockResolvedValue({
        call: jest.fn().mockResolvedValue([[1, ['key-count', 5]], [2, ['key-count', 9]]]),
      });

      await expect(service.getClusterSlotStatsResult('cpu-usec', 10, 'conn-1')).rejects.toThrow(
        'cluster-slot-stats-enabled',
      );
      await expect(service.getClusterSlotStatsResult('key-count', 10, 'conn-1')).resolves.toBeDefined();
    });

    it('warns once about a primary that keeps failing, and again after it recovered', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      mockDiscoveryService.discoverNodes.mockResolvedValue([
        { id: 'p1', address: '10.0.0.1:6379', role: 'master', state: 'healthy', slots: [[0, 8191]] },
        { id: 'p2', address: '10.0.0.3:6379', role: 'master', state: 'healthy', slots: [[8192, 16383]] },
      ]);
      let p2Up = false;
      mockDiscoveryService.getNodeConnection.mockImplementation(async (nodeId: string) =>
        nodeId === 'p2' && !p2Up
          ? Promise.reject(new Error('connect ETIMEDOUT'))
          : { call: jest.fn().mockResolvedValue([[1, ['key-count', 5]]]) },
      );
      const p2Warnings = () => warn.mock.calls.filter(([message]) => String(message).includes('10.0.0.3')).length;

      let now = Date.now();
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
      const p2Attempts = () =>
        mockDiscoveryService.getNodeConnection.mock.calls.filter(([nodeId]) => nodeId === 'p2').length;

      await service.getClusterSlotStatsResult('key-count', 10, 'conn-1');
      await service.getClusterSlotStatsResult('key-count', 10, 'conn-1');
      expect(p2Warnings()).toBe(1);
      // Unreachable on its announced address: skipped until the backoff ends.
      expect(p2Attempts()).toBe(1);

      now += 31_000;
      p2Up = true;
      await service.getClusterSlotStatsResult('key-count', 10, 'conn-1');
      expect(p2Attempts()).toBe(2);
      p2Up = false;
      await service.getClusterSlotStatsResult('key-count', 10, 'conn-1');
      expect(p2Warnings()).toBe(2);
      clock.mockRestore();
      warn.mockRestore();
    });
  });
});
