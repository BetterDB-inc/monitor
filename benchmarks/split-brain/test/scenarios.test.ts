import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gossipFilter, scenarios } from '../src/scenarios';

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
