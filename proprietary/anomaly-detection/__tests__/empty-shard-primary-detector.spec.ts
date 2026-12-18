import { ClusterNode, ClusterShard } from '@app/common/types/metrics.types';
import { MetricsParser } from '@app/database/parsers/metrics.parser';
import {
  detectEmptyShardPrimaries,
  emptyShardPrimarySignature,
} from '../empty-shard-primary-detector';

const EMPTY = 'b1834'.padEnd(40, '0');
const OWNER = 'df8ce'.padEnd(40, '0');
const REPLICA = 'd8ae5'.padEnd(40, '0');
const OTHER = 'e91a2'.padEnd(40, '0');

// CLUSTER NODES from the empty node, as read on Valkey 9.2.2 in the valkey#2261 state: it gave
// up slots 0-5460 to a node it had never seen and stayed a primary in that node's shard.
const LIVE_2261 = [
  `${EMPTY} 172.30.0.2:6379@16379 myself,master - 0 0 1 connected`,
  `${OWNER} 172.30.0.8:6379@16379 master - 0 1700000000000 8 connected 0-5460`,
  `${REPLICA} 172.30.0.6:6379@16379 slave ${OWNER} 0 1700000000000 8 connected`,
  `${OTHER} 172.30.0.3:6379@16379 master - 0 1700000000000 2 connected 5461-16383`,
].join('\n');

// CLUSTER SHARDS shows one shard with two nodes of role master: the owner, and the empty one
// with replication offset 0.
const SHARDS_2261: ClusterShard[] = [
  {
    shardId: 'shard-1',
    slots: [[0, 5460]],
    nodes: [
      { id: OWNER, role: 'master', replicationOffset: 5000 },
      { id: REPLICA, role: 'replica', replicationOffset: 5000 },
      { id: EMPTY, role: 'master', replicationOffset: 0 },
    ],
  },
  { shardId: 'shard-2', slots: [[5461, 16383]], nodes: [{ id: OTHER, role: 'master' }] },
];

const nodes = (text: string): ClusterNode[] => MetricsParser.parseClusterNodes(text);

describe('detectEmptyShardPrimaries', () => {
  it('finds the empty primary of the valkey#2261 state, as read on Valkey 9.2.2', () => {
    expect(detectEmptyShardPrimaries(nodes(LIVE_2261), SHARDS_2261)).toEqual([
      {
        nodeId: EMPTY,
        address: '172.30.0.2:6379@16379',
        ownerId: OWNER,
        ownerAddress: '172.30.0.8:6379@16379',
        shardId: 'shard-1',
        nodeEpoch: 1,
        ownerEpoch: 8,
      },
    ]);
  });

  it('finds nothing without CLUSTER SHARDS', () => {
    expect(detectEmptyShardPrimaries(nodes(LIVE_2261), undefined)).toEqual([]);
  });

  it.each(['fail', 'fail?', 'handshake', 'noaddr'])(
    'does not count a primary flagged %s',
    (flag) => {
      const text = LIVE_2261.replace('myself,master -', `myself,master,${flag} -`);
      expect(detectEmptyShardPrimaries(nodes(text), SHARDS_2261)).toEqual([]);
    },
  );

  it('does not count an owner flagged failed: a normal failover lists it beside the new one', () => {
    const text = LIVE_2261.replace(
      ' master - 0 1700000000000 8',
      ' master,fail - 0 1700000000000 8',
    );
    expect(detectEmptyShardPrimaries(nodes(text), SHARDS_2261)).toEqual([]);
  });

  it('finds nothing when both primaries of a shard own slots', () => {
    const text = LIVE_2261.replace(
      'myself,master - 0 0 1 connected',
      'myself,master - 0 0 1 connected 0-10',
    );
    expect(detectEmptyShardPrimaries(nodes(text), SHARDS_2261)).toEqual([]);
  });

  it('finds nothing for a fresh empty primary in its own shard', () => {
    const shards: ClusterShard[] = [
      { ...SHARDS_2261[0], nodes: SHARDS_2261[0].nodes.filter((each) => each.id !== EMPTY) },
      SHARDS_2261[1],
      { shardId: 'shard-3', slots: [], nodes: [{ id: EMPTY, role: 'master' }] },
    ];
    expect(detectEmptyShardPrimaries(nodes(LIVE_2261), shards)).toEqual([]);
  });

  it('finds nothing when the shard lists a node CLUSTER NODES does not', () => {
    const text = LIVE_2261.split('\n')
      .filter((line) => !line.startsWith(EMPTY))
      .join('\n');
    expect(detectEmptyShardPrimaries(nodes(text), SHARDS_2261)).toEqual([]);
  });

  it('signs a finding with the empty node and its owner', () => {
    const [finding] = detectEmptyShardPrimaries(nodes(LIVE_2261), SHARDS_2261);
    expect(emptyShardPrimarySignature(finding)).toBe(`${EMPTY}|${OWNER}`);
  });
});
