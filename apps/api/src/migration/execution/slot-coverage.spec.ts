import {
  SlotCoverage,
  SlotTally,
  assignedSlots,
  nodeAddresses,
  notServedHere,
  ownServedSlots,
  slotOwners,
  slotRangesText,
} from './slot-coverage';

const slots = (...from: number[]) => new Set(from);

describe('notServedHere', () => {
  it.each(['MOVED 5 10.0.0.2:6379', 'ASK 5 10.0.0.2:6379', 'TRYAGAIN x', 'CLUSTERDOWN x'])(
    'reads %s as a key that lives elsewhere',
    (message) => expect(notServedHere(message)).toBe(true),
  );

  it.each([undefined, 'NOPERM no', 'Command timed out', 'ERR MOVED is not a command'])(
    'does not read %s that way',
    (message) => expect(notServedHere(message)).toBe(false),
  );
});

describe('ownServedSlots', () => {
  it('takes the slots of the own line only, without the ones it is migrating out', () => {
    const raw = [
      'a 10.0.0.1:6379@16379 myself,master - 0 0 1 connected 0-4 [3->-b]',
      'b 10.0.0.2:6379@16379 master - 0 0 2 connected 5-9',
    ].join('\n');
    expect([...ownServedSlots(raw)]).toEqual([0, 1, 2, 4]);
  });

  it('gives none for a replica', () => {
    const raw = [
      'a 10.0.0.1:6379@16379 myself,slave b 0 0 1 connected',
      'b 10.0.0.2:6379@16379 master - 0 0 2 connected 0-9',
    ].join('\n');
    expect(ownServedSlots(raw).size).toBe(0);
  });
});

describe('slotOwners', () => {
  it('maps slots to the live primaries, and leaves out the slots of a failed one', () => {
    const owners = slotOwners(
      [
        'a 10.0.0.1:6379@16379 myself,master - 0 0 1 connected 0',
        'b 10.0.0.2:6379@16379,b.internal master - 0 0 2 connected 1',
        'c 10.0.0.3:6379@16379 master,fail - 0 0 3 connected 2',
        'd 10.0.0.4:6379@16379 master,fail? - 0 0 4 connected 3',
        'e 10.0.0.5:6379@16379 slave a 0 0 1 connected',
      ].join('\n'),
    );
    expect([...owners]).toEqual([
      [0, { host: '10.0.0.1', port: 6379 }],
      [1, { host: '10.0.0.2', port: 6379, hostname: 'b.internal' }],
      [3, { host: '10.0.0.4', port: 6379 }],
    ]);
  });
});

describe('assignedSlots and nodeAddresses', () => {
  const raw = [
    'a 10.0.0.1:6379@16379 myself,master - 0 0 1 connected 0',
    'c 10.0.0.3:6379@16379 master,fail - 0 0 3 connected 2-3',
    'e 10.0.0.5:6379@16379,e.internal slave a 0 0 1 connected',
    'f :0@0 master,noaddr - 0 0 4 connected',
  ].join('\n');
  it('keeps the slots of a failed primary', () => {
    expect([...assignedSlots(raw)]).toEqual([0, 2, 3]);
  });
  it('lists every node with an address, replicas included', () => {
    expect(nodeAddresses(raw)).toEqual([
      { host: '10.0.0.1', port: 6379 },
      { host: '10.0.0.3', port: 6379 },
      { host: '10.0.0.5', port: 6379, hostname: 'e.internal' },
    ]);
  });
});

describe('SlotCoverage', () => {
  it('covers a slot one node served from before its scan until after it', () => {
    const coverage = new SlotCoverage();
    coverage.begin('a', slots(1, 2));
    coverage.finish('a', slots(1, 2));
    expect([...coverage.uncovered([1, 2, 3])]).toEqual([3]);
  });

  it('returns from finish only the slots no earlier scan covered', () => {
    const coverage = new SlotCoverage();
    coverage.begin('a', slots(1, 2));
    expect([...coverage.finish('a', slots(1, 2))]).toEqual([1, 2]);
    coverage.begin('c', slots(2, 3));
    expect([...coverage.finish('c', slots(2, 3))]).toEqual([3]);
    expect([1, 2, 3, 4].map((slot) => coverage.isCovered(slot))).toEqual([true, true, true, false]);
  });

  it('does not cover a slot that moved to a node scanned earlier', () => {
    const coverage = new SlotCoverage();
    coverage.begin('a', slots(1));
    coverage.finish('a', slots(1));
    coverage.begin('b', slots(2, 3));
    coverage.finish('b', slots(3));
    expect([...coverage.uncovered([1, 2, 3])]).toEqual([2]);
  });

  it('does not cover a slot that left and came back between two looks', () => {
    const coverage = new SlotCoverage();
    coverage.begin('a', slots(1, 2));
    expect(coverage.observe('a', slots(2))).toBe(1);
    coverage.finish('a', slots(1, 2));
    expect([...coverage.uncovered([1, 2])]).toEqual([1]);
  });

  it('does not cover a slot the node arrived at during its scan', () => {
    const coverage = new SlotCoverage();
    coverage.begin('a', slots(1));
    coverage.finish('a', slots(1, 2));
    expect([...coverage.uncovered([1, 2])]).toEqual([2]);
  });

  it('does not cover a slot the node refused a key of, nor any slot of an abandoned scan', () => {
    const coverage = new SlotCoverage();
    coverage.begin('a', slots(1, 2));
    coverage.lose('a', 1);
    coverage.finish('a', slots(1, 2));
    coverage.begin('b', slots(3));
    coverage.abandon('b');
    coverage.finish('b', slots(3));
    expect([...coverage.uncovered([1, 2, 3])]).toEqual([1, 3]);
  });
});

describe('SlotTally', () => {
  it('sums what every slot but the kept ones was counted as', () => {
    const tally = new SlotTally();
    tally.add(1, 'transferred');
    tally.add(1, 'skipped');
    tally.add(1, 'gone');
    tally.add(2, 'transferred');
    expect(tally.except(slots(2))).toEqual({ processed: 3, transferred: 1, skipped: 1 });
    expect(tally.except(slots(1))).toEqual({ processed: 1, transferred: 1, skipped: 0 });
    expect(tally.except(slots())).toEqual({ processed: 4, transferred: 2, skipped: 1 });
  });
});

describe('slotRangesText', () => {
  it('joins neighbours and caps the list', () => {
    expect(slotRangesText([5, 3, 4, 9])).toBe('3-5, 9');
    expect(slotRangesText(Array.from({ length: 10 }, (_, i) => i * 2))).toBe(
      '0, 2, 4, 6, 8, 10, 12, 14 and 2 more',
    );
  });
});
