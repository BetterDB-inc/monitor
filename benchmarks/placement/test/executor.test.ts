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

const exporting: LoadModel = {
  shards: evenShards(2),
  baseCpuUsecPerSlot: 0,
  baseBytesPerSlot: 0,
  keysPerSlot: 1,
  hotSlots: [
    { slot: 0, cpuUsecPerSecond: 0, keyCount: 16_384, writeBytesPerSecond: 4 * 1024 ** 2 },
  ],
};
const MIB = 1024 ** 2;

function exportStarted(hardBytes: number) {
  const clock = { now: 0 };
  const cluster = new EmulatedCluster(exporting, clock);
  cluster.enableExport({
    limit: { hardBytes, softBytes: 0, softSeconds: 0 },
    snapshotBytesPerSecond: 16 * MIB,
  });
  return { clock, cluster };
}

test('a slot export holds the writes of its slots while it snapshots, then replicates', () => {
  const { clock, cluster } = exportStarted(256 * MIB);
  const moved = cluster.migrateSlots(a, b, [[0, 0]]);
  assert.ok(moved.ok);

  clock.now = 4_000;
  cluster.advance();
  assert.equal(cluster.exportBufferOf(a), 16 * MIB);
  assert.equal(cluster.report().jobViews[0].phase, 'snapshotting');

  clock.now = 9_000;
  cluster.advance();
  // 32 MiB peaked at 8 s, then drains at 16 - 4 MiB/s for one second.
  assert.equal(cluster.exportBufferOf(a), 20 * MIB);
  assert.equal(cluster.report().jobViews[0].phase, 'replicating');
});

test('a slot export fails and counts a disconnection once its buffer passes the hard limit', () => {
  const { clock, cluster } = exportStarted(32 * MIB);
  const moved = cluster.migrateSlots(a, b, [[0, 0]]);
  assert.ok(moved.ok);

  clock.now = 8_000;
  cluster.advance();

  assert.equal(moved.job.state, 'failed');
  assert.equal(cluster.disconnections.get(a), 1);
  assert.ok(cluster.owns(a, [[0, 0]]));
  assert.match(cluster.report().failed[0].message, /^Connection lost to target/);
});

test('a slot export that stays under the limit finishes and moves the slot', () => {
  const { clock, cluster } = exportStarted(256 * MIB);
  const moved = cluster.migrateSlots(a, b, [[0, 0]]);
  assert.ok(moved.ok);

  clock.now = moved.job.finishAt;
  cluster.advance();

  assert.equal(moved.job.state, 'finished');
  assert.equal(cluster.disconnections.get(a), undefined);
  assert.ok(cluster.owns(b, [[0, 0]]));
});

test('a slot export whose writes outpace the drain fails while it replicates', () => {
  const clock = { now: 0 };
  const hot: LoadModel = {
    ...exporting,
    hotSlots: [{ slot: 0, cpuUsecPerSecond: 0, keyCount: 16_384, writeBytesPerSecond: 20 * MIB }],
  };
  const cluster = new EmulatedCluster(hot, clock);
  // 128 MiB at 16 MiB/s snapshots for 8 s; 20 MiB/s of writes peak at 160 MiB, under the limit.
  cluster.enableExport({
    limit: { hardBytes: 170 * MIB, softBytes: 0, softSeconds: 0 },
    snapshotBytesPerSecond: 16 * MIB,
  });
  const moved = cluster.migrateSlots(a, b, [[0, 0]]);
  assert.ok(moved.ok);

  clock.now = 8_000;
  cluster.advance();
  assert.equal(moved.job.state, 'running');
  assert.equal(cluster.report().jobViews[0].phase, 'replicating');

  clock.now = 12_000;
  cluster.advance();

  assert.equal(moved.job.state, 'failed');
  assert.equal(cluster.disconnections.get(a), 1);
});

test('a slot export fails when its buffer passed the limit between two advances', () => {
  const { clock, cluster } = exportStarted(28 * MIB);
  const moved = cluster.migrateSlots(a, b, [[0, 0]]);
  assert.ok(moved.ok);

  // 20 MiB at 5 s and 8 MiB at 10 s, but 32 MiB at 8 s.
  clock.now = 5_000;
  cluster.advance();
  assert.equal(moved.job.state, 'running');
  clock.now = 10_000;
  cluster.advance();

  assert.equal(moved.job.state, 'failed');
  assert.equal(cluster.disconnections.get(a), 1);
});

test('a slot export drains its buffer while it replicates and finishes once it is empty', () => {
  const { clock, cluster } = exportStarted(256 * MIB);
  const moved = cluster.migrateSlots(a, b, [[0, 0]]);
  assert.ok(moved.ok);

  clock.now = 8_000;
  cluster.advance();
  assert.equal(cluster.exportBufferOf(a), 32 * MIB);

  clock.now = 18_000;
  cluster.advance();
  assert.equal(moved.job.state, 'finished');
  assert.equal(cluster.exportBufferOf(a), 0);
});
