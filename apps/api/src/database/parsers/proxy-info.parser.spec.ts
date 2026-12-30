import { InfoParser } from './info.parser';
import { foldProxyShards, isProxyServer } from './proxy-info.parser';

// Two shards, in valkey-proxy's INFO format.
const PROXY_INFO = [
  '# Server',
  'valkey_version:9.1.0',
  'server_mode:standalone',
  'proxy_version:0.1.0',
  'run_id:proxyrun',
  '',
  '# Clients',
  'connected_clients:3',
  '',
  '# Memory',
  'shard0:addr=127.0.0.1:7001,node_id=aaa,status=ok',
  'shard0_used_memory:1000',
  'shard0_used_memory_human:1000B',
  'shard0_used_memory_rss:3000',
  'shard0_mem_fragmentation_ratio:3.00',
  'shard0_maxmemory:4096',
  'shard0_maxmemory_human:4.00K',
  'shard0_maxmemory_policy:allkeys-lru',
  'shard0_used_memory_peak_perc:50.00%',
  'shard0_total_system_memory:68000000',
  'shard1:addr=127.0.0.1:7002,node_id=bbb,status=ok',
  'shard1_used_memory:3000',
  'shard1_used_memory_human:2.93K',
  'shard1_used_memory_rss:3000',
  'shard1_mem_fragmentation_ratio:1.00',
  'shard1_maxmemory:4096',
  'shard1_maxmemory_human:4.00K',
  'shard1_maxmemory_policy:allkeys-lru',
  'shard1_used_memory_peak_perc:75.50%',
  'shard1_total_system_memory:68000000',
  '',
  '# Persistence',
  'shard0:addr=127.0.0.1:7001,node_id=aaa,status=ok',
  'shard0_loading:0',
  'shard0_rdb_changes_since_last_save:5',
  'shard0_rdb_last_save_time:1700000100',
  'shard0_rdb_current_bgsave_time_sec:-1',
  'shard0_aof_current_rewrite_time_sec:-1',
  'shard0_rdb_last_cow_size:4096',
  'shard0_aof_last_cow_size:0',
  'shard0_module_fork_last_cow_size:0',
  'shard0_rdb_last_bgsave_status:ok',
  'shard1:addr=127.0.0.1:7002,node_id=bbb,status=ok',
  'shard1_loading:1',
  'shard1_rdb_changes_since_last_save:7',
  'shard1_rdb_last_save_time:1700000000',
  'shard1_rdb_current_bgsave_time_sec:10',
  'shard1_aof_current_rewrite_time_sec:-1',
  'shard1_rdb_last_cow_size:8192',
  'shard1_aof_last_cow_size:2048',
  'shard1_module_fork_last_cow_size:0',
  'shard1_rdb_last_bgsave_status:err',
  '',
  '# Stats',
  'shard0:addr=127.0.0.1:7001,node_id=aaa,status=ok',
  'shard0_instantaneous_ops_per_sec:100',
  'shard0_keyspace_hits:10',
  'shard0_latest_fork_usec:200',
  'shard1:addr=127.0.0.1:7002,node_id=bbb,status=ok',
  'shard1_instantaneous_ops_per_sec:50',
  'shard1_keyspace_hits:30',
  'shard1_latest_fork_usec:900',
  '',
  '# Commandstats',
  'shard0:addr=127.0.0.1:7001,node_id=aaa,status=ok',
  'shard0_cmdstat_get:calls=10,usec=100,usec_per_call=10.00,rejected_calls=0,failed_calls=1',
  'shard1:addr=127.0.0.1:7002,node_id=bbb,status=ok',
  'shard1_cmdstat_get:calls=30,usec=60,usec_per_call=2.00,rejected_calls=2,failed_calls=0',
  'shard1_cmdstat_set:calls=4,usec=8,usec_per_call=2.00,rejected_calls=0,failed_calls=0',
  '',
  '# Latencystats',
  'shard0:addr=127.0.0.1:7001,node_id=aaa,status=ok',
  'shard0_latency_percentiles_usec_get:p50=1.00,p99=9.00,p99.9=20.00',
  'shard1:addr=127.0.0.1:7002,node_id=bbb,status=ok',
  'shard1_latency_percentiles_usec_get:p50=2.00,p99=5.00,p99.9=30.00',
  '',
  '# Errorstats',
  'shard0:addr=127.0.0.1:7001,node_id=aaa,status=ok',
  'shard0_errorstat_ERR:count=3',
  'shard1:addr=127.0.0.1:7002,node_id=bbb,status=ok',
  'shard1_errorstat_ERR:count=4',
  '',
  '# Keyspace',
  'db0:keys=20,expires=2,avg_ttl=0',
  '',
].join('\r\n');

describe('foldProxyShards', () => {
  const info = foldProxyShards(InfoParser.parse(PROXY_INFO));
  const section = (name: string) => info[name] as Record<string, string>;

  it('recognizes valkey-proxy from INFO server', () => {
    expect(isProxyServer(section('server'))).toBe(true);
    expect(isProxyServer({ valkey_version: '9.1.0' })).toBe(false);
  });

  it('changes the run id when a shard fails over, and keeps the proxy run id', () => {
    const server = section('server');
    expect(server.proxy_run_id).toBe('proxyrun');
    expect(server.run_id).toMatch(/^[0-9a-f]{40}$/);
    const failedOver = foldProxyShards(
      InfoParser.parse(PROXY_INFO.replaceAll('node_id=bbb', 'node_id=ccc')),
    );
    const after = failedOver.server as Record<string, string>;
    expect(after.proxy_run_id).toBe('proxyrun');
    expect(after.run_id).not.toBe(server.run_id);
    const again = foldProxyShards(InfoParser.parse(PROXY_INFO)).server as Record<string, string>;
    expect(again.run_id).toBe(server.run_id);
  });

  it('keeps the proxy run id when INFO lists no shards', () => {
    const only = foldProxyShards(
      InfoParser.parse('# Server\r\nproxy_version:0.1.0\r\nrun_id:proxyrun\r\n'),
    );
    expect(only.server).toEqual({ proxy_version: '0.1.0', run_id: 'proxyrun' });
  });

  it('keeps the sections the proxy answers itself', () => {
    expect(section('clients')).toEqual({ connected_clients: '3' });
    expect(section('keyspace')).toEqual({ db0: 'keys=20,expires=2,avg_ttl=0' });
  });

  it('sums memory, recomputes the ratio and the human sizes, and drops host-wide values', () => {
    const memory = section('memory');
    expect(memory.used_memory).toBe('4000');
    expect(memory.used_memory_human).toBe('3.91K');
    expect(memory.mem_fragmentation_ratio).toBe('1.50');
    expect(memory.maxmemory).toBe('8192');
    expect(memory.maxmemory_human).toBe('8.00K');
    expect(memory.maxmemory_policy).toBe('allkeys-lru');
    expect(memory.used_memory_peak_perc).toBe('75.50%');
    expect(memory.total_system_memory).toBeUndefined();
    expect(Object.keys(memory).some((k) => k.startsWith('shard'))).toBe(false);
  });

  it('reports no maxmemory when any shard has none', () => {
    const one = foldProxyShards(
      InfoParser.parse('# Memory\r\nshard0_maxmemory:0\r\nshard1_maxmemory:4096\r\n'),
    );
    expect((one.memory as Record<string, string>).maxmemory).toBe('0');
  });

  it('takes the oldest save, any shard loading, and a failed status', () => {
    const persistence = section('persistence');
    expect(persistence.loading).toBe('1');
    expect(persistence.rdb_changes_since_last_save).toBe('12');
    expect(persistence.rdb_last_save_time).toBe('1700000000');
    expect(persistence.rdb_last_bgsave_status).toBe('err');
  });

  it('sums counters and rates, and takes the longest fork', () => {
    const stats = section('stats');
    expect(stats.instantaneous_ops_per_sec).toBe('150');
    expect(stats.keyspace_hits).toBe('40');
    expect(stats.latest_fork_usec).toBe('900');
  });

  it('takes the longest running save and the largest copy-on-write', () => {
    const persistence = section('persistence');
    expect(persistence.rdb_current_bgsave_time_sec).toBe('10');
    expect(persistence.aof_current_rewrite_time_sec).toBe('-1');
    expect(persistence.rdb_last_cow_size).toBe('8192');
    expect(persistence.aof_last_cow_size).toBe('2048');
    expect(persistence.module_fork_last_cow_size).toBe('0');
  });

  it('fails when a shard did not answer', () => {
    const failedShard = PROXY_INFO.replace(
      'shard1:addr=127.0.0.1:7002,node_id=bbb,status=ok',
      'shard1:addr=127.0.0.1:7002,node_id=bbb,status=error',
    );
    expect(() => foldProxyShards(InfoParser.parse(failedShard))).toThrow('shard1');
    const failedSum = `${PROXY_INFO}# Proxy\r\ninfo_shards_queried:2\r\ninfo_shards_failed:1\r\n`;
    expect(() => foldProxyShards(InfoParser.parse(failedSum))).toThrow('1 shard(s)');
  });

  it("keeps the proxy's run id when a shard did not answer and the shards are optional", () => {
    const failedShard = PROXY_INFO.replace(
      'shard1:addr=127.0.0.1:7002,node_id=bbb,status=ok',
      'shard1:addr=127.0.0.1:7002,node_id=bbb,status=error',
    );
    for (const text of [
      failedShard,
      `${PROXY_INFO}# Proxy\r\ninfo_shards_queried:2\r\ninfo_shards_failed:1\r\n`,
    ]) {
      const partial = foldProxyShards(InfoParser.parse(text), { shardsOptional: true });
      const server = partial.server as Record<string, string>;
      expect(server.run_id).toBe('proxyrun');
      expect(server.proxy_run_id).toBe('proxyrun');
      expect(partial.memory).toBeUndefined();
      expect((partial.clients as Record<string, string>).connected_clients).toBe('3');
    }
  });

  it("takes the event loop's time per cycle and cycles per second from the busiest shard", () => {
    const stats = foldProxyShards(
      InfoParser.parse(
        [
          '# Stats',
          'shard0:addr=127.0.0.1:7001,node_id=aaa,status=ok',
          'shard0_instantaneous_eventloop_cycles_per_sec:17164',
          'shard0_instantaneous_eventloop_duration_usec:26',
          'shard1:addr=127.0.0.1:7002,node_id=bbb,status=ok',
          'shard1_instantaneous_eventloop_cycles_per_sec:9251',
          'shard1_instantaneous_eventloop_duration_usec:32',
          '',
        ].join('\r\n'),
      ),
    ).stats as Record<string, string>;
    expect(stats.instantaneous_eventloop_cycles_per_sec).toBe('17164');
    expect(stats.instantaneous_eventloop_duration_usec).toBe('26');
  });

  it('counts functions and scripts once, and reports the slowest shard to load', () => {
    const folded = foldProxyShards(
      InfoParser.parse(
        [
          '# Memory',
          'shard0:addr=127.0.0.1:7001,node_id=aaa,status=ok',
          'shard0_number_of_functions:3',
          'shard0_number_of_libraries:1',
          'shard0_number_of_cached_scripts:2',
          'shard1:addr=127.0.0.1:7002,node_id=bbb,status=ok',
          'shard1_number_of_functions:3',
          'shard1_number_of_libraries:1',
          'shard1_number_of_cached_scripts:2',
          '# Persistence',
          'shard0:addr=127.0.0.1:7001,node_id=aaa,status=ok',
          'shard0_loading_start_time:1700000100',
          'shard0_loading_eta_seconds:5',
          'shard0_loading_loaded_perc:80.00',
          'shard0_aof_pending_rewrite:1',
          'shard1:addr=127.0.0.1:7002,node_id=bbb,status=ok',
          'shard1_loading_start_time:1700000000',
          'shard1_loading_eta_seconds:40',
          'shard1_loading_loaded_perc:20.00',
          'shard1_aof_pending_rewrite:1',
          '',
        ].join('\r\n'),
      ),
    );
    expect(folded.memory).toEqual({
      number_of_functions: '3',
      number_of_libraries: '1',
      number_of_cached_scripts: '2',
    });
    expect(folded.persistence).toEqual({
      loading_start_time: '1700000000',
      loading_eta_seconds: '40',
      loading_loaded_perc: '20.00',
      aof_pending_rewrite: '1',
    });
  });

  it('drops the shard lines from a section the shards had nothing to add to', () => {
    const folded = foldProxyShards(
      InfoParser.parse(
        [
          '# Errorstats',
          'shard0:addr=127.0.0.1:7001,node_id=aaa,status=ok',
          'shard1:addr=127.0.0.1:7002,node_id=bbb,status=ok',
          '',
        ].join('\r\n'),
      ),
    );
    expect(folded.errorstats).toEqual({});
  });

  it('sums command stats and recomputes usec_per_call', () => {
    const cmds = section('commandstats');
    expect(cmds.cmdstat_get).toBe(
      'calls=40,usec=160,usec_per_call=4.00,rejected_calls=2,failed_calls=1',
    );
    expect(cmds.cmdstat_set).toBe(
      'calls=4,usec=8,usec_per_call=2.00,rejected_calls=0,failed_calls=0',
    );
  });

  it('takes the worst shard for latency percentiles and sums errors', () => {
    expect(section('latencystats').latency_percentiles_usec_get).toBe(
      'p50=2.00,p99=9.00,p99.9=30.00',
    );
    expect(section('errorstats').errorstat_ERR).toBe('count=7');
  });

  describe('the fullest shard', () => {
    const memoryOf = (text: string) =>
      foldProxyShards(InfoParser.parse(text)).memory as Record<string, string>;

    it('names the fullest shard with a limit and its memory', () => {
      const memory = section('memory');
      expect(memory.proxy_fullest_shard_addr).toBe('127.0.0.1:7002');
      expect(memory.proxy_fullest_shard_used_memory).toBe('3000');
      expect(memory.proxy_fullest_shard_maxmemory).toBe('4096');
      expect(memory.used_memory).toBe('4000');
      expect(memory.maxmemory).toBe('8192');
    });

    it('judges the shards by ratio, not by bytes', () => {
      const memory = memoryOf(
        PROXY_INFO.replace('shard0_maxmemory:4096', 'shard0_maxmemory:100000')
          .replace('shard0_used_memory:1000', 'shard0_used_memory:3000')
          .replace('shard1_used_memory:3000', 'shard1_used_memory:2000')
          .replace('shard1_maxmemory:4096', 'shard1_maxmemory:2048'),
      );
      expect(memory.proxy_fullest_shard_addr).toBe('127.0.0.1:7002');
      expect(memory.proxy_fullest_shard_used_memory).toBe('2000');
      expect(memory.proxy_fullest_shard_maxmemory).toBe('2048');
    });

    it('skips a shard without a limit, while the total maxmemory is still 0', () => {
      const memory = memoryOf(PROXY_INFO.replace('shard0_maxmemory:4096', 'shard0_maxmemory:0'));
      expect(memory.maxmemory).toBe('0');
      expect(memory.proxy_fullest_shard_addr).toBe('127.0.0.1:7002');
      expect(memory.proxy_fullest_shard_used_memory).toBe('3000');
    });

    it('adds nothing when no shard has a limit', () => {
      const memory = memoryOf(
        PROXY_INFO.replace('shard0_maxmemory:4096', 'shard0_maxmemory:0').replace(
          'shard1_maxmemory:4096',
          'shard1_maxmemory:0',
        ),
      );
      expect(Object.keys(memory).some((k) => k.startsWith('proxy_fullest_'))).toBe(false);
    });
  });

  it('takes io_threads_active from one shard, not the sum', () => {
    const folded = foldProxyShards(
      InfoParser.parse('# Stats\r\nshard0_io_threads_active:1\r\nshard1_io_threads_active:1\r\n'),
    );
    expect((folded.stats as Record<string, string>).io_threads_active).toBe('1');
  });
});
