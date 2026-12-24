import { ClusterNode, ClusterShard } from '@app/common/types/metrics.types';

/**
 * Detects the state valkey-io/valkey#2261 leaves behind: two primaries in one shard. The old
 * primary was down while a node it had never seen took over its slots. When it comes back with
 * `cluster-allow-replica-migration no`, it first sees the new owner under a random shard id,
 * gives up its slots ("I am now an empty primary") and deletes its keys in them. Then it learns
 * the owner's real shard id and stays an empty primary in the owner's shard for good.
 *
 * One node's `CLUSTER NODES` never lists a slot under two primaries, so the slots alone show
 * nothing. `CLUSTER SHARDS` does: one shard lists two nodes with `role: master`, the owner with
 * the shard's slots and the empty one. The node's own lines in `CLUSTER NODES` say which of the
 * two owns slots.
 *
 * The fix is `CLUSTER REPLICATE <owner-id>` on the empty node. Valkey accepts it only from a
 * primary with no slots and no keys, so nothing can be lost.
 */

export interface EmptyShardPrimary {
  /** The primary that owns no slots. */
  nodeId: string;
  address: string;
  /** The primary of the same shard that owns its slots. */
  ownerId: string;
  ownerAddress: string;
  shardId: string;
  nodeEpoch: number;
  ownerEpoch: number;
}

/**
 * A node carrying any of these flags is down or not known to the cluster yet, so it does not
 * count as a primary of its shard: a failed old primary still listed beside the replica that
 * took its place is a normal failover.
 */
const NON_LIVE_FLAGS = ['fail', 'fail?', 'handshake', 'noaddr'];

const isLivePrimary = (line: ClusterNode | undefined): line is ClusterNode =>
  !!line &&
  line.flags.includes('master') &&
  !NON_LIVE_FLAGS.some((flag) => line.flags.includes(flag));

/**
 * Every primary that owns no slots in a shard where exactly one other primary owns slots. A
 * shard whose `CLUSTER SHARDS` entry lists one primary, or two that both own slots, is not a
 * finding, and neither is an empty primary alone in its own shard (a node added for a scale-out
 * before it is given slots). Without `CLUSTER SHARDS` nothing is found.
 */
export function detectEmptyShardPrimaries(
  nodes: ClusterNode[],
  shards: ClusterShard[] | undefined,
): EmptyShardPrimary[] {
  if (!shards) return [];
  const lines = new Map(nodes.map((line) => [line.id, line]));
  const findings: EmptyShardPrimary[] = [];
  for (const shard of shards) {
    const primaries = shard.nodes
      .filter((member) => member.role === 'master')
      .map((member) => lines.get(member.id))
      .filter(isLivePrimary);
    if (primaries.length < 2) continue;
    const owners = primaries.filter((line) => line.slots.length > 0);
    if (owners.length !== 1) continue;
    const [owner] = owners;
    for (const empty of primaries.filter((line) => line.slots.length === 0)) {
      findings.push({
        nodeId: empty.id,
        address: empty.address,
        ownerId: owner.id,
        ownerAddress: owner.address,
        shardId: shard.shardId ?? '',
        nodeEpoch: empty.configEpoch,
        ownerEpoch: owner.configEpoch,
      });
    }
  }
  return findings;
}

/** Stable signature of a finding across polls: the empty node and the owner. */
export function emptyShardPrimarySignature(finding: EmptyShardPrimary): string {
  return `${finding.nodeId}|${finding.ownerId}`;
}
