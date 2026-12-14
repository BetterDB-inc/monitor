import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EmulatedCluster } from '../src/executor';
import { type LoadModel, evenShards } from '../src/model';

const model: LoadModel = {
  shards: evenShards(2),
  baseCpuUsecPerSlot: 0,
  baseBytesPerSlot: 0,
  keysPerSlot: 1,
  hotSlots: [{ slot: 0, cpuUsecPerSecond: 1_000_000, keyCount: 1 }],
};
const [a, b] = model.shards.map((shard) => shard.nodeId);

function started() {
  const clock = { now: 0 };
  const cluster = new EmulatedCluster(model, clock);
  cluster.nodeCpuSec();
  return { clock, cluster };
}

test('a slot that moves between two reads counts on each node for the time it was there', () => {
  const { clock, cluster } = started();
  const moved = cluster.migrateSlots(a, b, [[0, 0]]);
  assert.ok(moved.ok);
  clock.now = moved.job.finishAt;
  cluster.advance();
  clock.now = moved.job.finishAt + 4_000;

  const read = cluster.nodeCpuSec();

  assert.equal(read[a], moved.job.finishAt / 1000);
  assert.equal(read[b], 4);
});

test('added CPU counts only from the moment it is added', () => {
  const { clock, cluster } = started();
  clock.now = 6_000;
  cluster.setExtraCpu(b, 500_000);
  clock.now = 10_000;

  assert.equal(cluster.nodeCpuSec()[b], 2);
});

test('CPU kept on a node and the per-node overhead count only from the moment they are set', () => {
  const { clock, cluster } = started();
  clock.now = 5_000;
  cluster.keepCpuOn(0, b);
  cluster.setCpuOverhead(100_000);
  clock.now = 10_000;

  const read = cluster.nodeCpuSec();

  assert.equal(read[a], 5.5);
  assert.equal(read[b], 5.5);
});
