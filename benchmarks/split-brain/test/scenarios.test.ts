import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gossipFilter, listsNode, scenarios } from '../src/scenarios';

test('the gossip filter resets any TCP segment that names the node, so the link reconnects instead of stalling', () => {
  assert.equal(
    gossipFilter('iptables-legacy', 'abcd'),
    'iptables-legacy -I INPUT -p tcp -m string --algo bm --string abcd -j REJECT --reject-with tcp-reset',
  );
});

test('the lasting partial join is a fault next to the partial join that heals', () => {
  const byName = new Map(scenarios(5_000).map((scenario) => [scenario.name, scenario]));
  assert.equal(byName.get('partial-join')?.kind, 'fault');
  assert.equal(byName.get('partial-join-lasting')?.kind, 'fault');
});

test('a node is listed only by a line of its own, not as the primary of a replica', () => {
  const view = [
    'aaaa 10.0.0.1:6379@16379 myself,master - 0 0 1 connected 0-16383',
    'bbbb 10.0.0.2:6379@16379 slave aaaa 0 0 1 connected',
  ].join('\n');
  assert.equal(listsNode(view, 'aaaa'), true);
  assert.equal(listsNode(view, 'bbbb'), true);
  assert.equal(listsNode(view, 'aaa'), false);
  assert.equal(listsNode(view, 'cccc'), false);
});
