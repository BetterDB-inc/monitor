import type { Action, ActionNodeResult, BgsaveRetryPayload } from '@betterdb/shared';
import { actionOutcomeOf } from '../sources/action-outcome.mapper';

const NOW = Date.UTC(2026, 11, 1, 12, 0);

const node = (nodeId: string, status: ActionNodeResult['status']): ActionNodeResult => ({
  nodeId,
  address: `10.0.0.${nodeId.slice(1)}:6379`,
  status,
  message: null,
  before: '0',
  after: '100',
  at: NOW,
});

function action(overrides: Partial<Action> = {}): Action {
  return {
    id: 'act:1',
    connectionId: 'seed',
    kind: 'config_set',
    state: 'succeeded',
    modeAtCreation: 'approve',
    findingKey: 'drift:latency-monitor-threshold:a:b',
    title: 'Set latency-monitor-threshold to 100 on 10.0.0.3:6379',
    reason: '2 of 3 nodes have latency-monitor-threshold 100.',
    nodeIds: ['n3'],
    commands: [],
    payload: {
      source: 'drift',
      parameter: 'latency-monitor-threshold',
      target: '100',
      persist: false,
      nodes: [{ nodeId: 'n3', address: '10.0.0.3:6379', current: '0' }],
    },
    gateDecisions: [],
    proposedBy: 'system',
    approvedBy: {
      source: 'ui',
      userId: 'u1',
      email: 'admin@example.com',
      via: 'session',
      tokenId: null,
    },
    rejectedReason: null,
    result: { nodes: [node('n3', 'done')], verified: true, warnings: [] },
    revertOf: null,
    revertedBy: null,
    createdAt: NOW - 120_000,
    approvedAt: NOW - 90_000,
    startedAt: NOW - 60_000,
    endedAt: NOW - 30_000,
    expiresAt: NOW + 1_000_000,
    message: 'Done and verified.',
    ...overrides,
  };
}

describe('actionOutcomeOf', () => {
  describe('node_forget', () => {
    const forget = (overrides: Partial<Action> = {}) =>
      action({
        kind: 'node_forget',
        findingKey: 'forget:ghost000aaaa',
        title: 'Forget ghost node ghost000 at 10.0.0.1:6379',
        payload: {
          ghostId: 'ghost000aaaa',
          ghostIds: ['ghost000aaaa'],
          endpoint: '10.0.0.1:6379',
          liveId: 'live0000bbbb',
          nodes: [
            { nodeId: 'n2', address: '10.0.0.2:6379' },
            { nodeId: 'n3', address: '10.0.0.3:6379' },
          ],
        },
        result: {
          nodes: [
            { ...node('n2', 'done'), before: null, after: null },
            { ...node('n3', 'skipped'), before: null, after: null },
          ],
          verified: true,
          warnings: [],
        },
        ...overrides,
      });

    it('counts a verified forget as improved: no node listed the ghost right after', () => {
      expect(actionOutcomeOf(forget())).toMatchObject({
        kind: 'node_forget',
        verdict: 'improved',
        detail: 'Forgot ghost000 on 1 node; no node listed it right after.',
        verifiedAt: NOW - 30_000,
      });
    });

    it('does not credit a forget where every node had already forgotten the ghost', () => {
      const skipped = { ...node('n2', 'skipped'), before: null, after: null };
      expect(
        actionOutcomeOf(forget({ result: { nodes: [skipped], verified: true, warnings: [] } })),
      ).toMatchObject({
        verdict: 'not_measured',
        detail: 'Every node had already forgotten ghost000; nothing was changed.',
      });
    });

    it('does not credit a forget found in place after a restart, without its own check', () => {
      const done = { ...node('n2', 'done'), before: null, after: null };
      expect(
        actionOutcomeOf(forget({ result: { nodes: [done], verified: false, warnings: [] } })),
      ).toMatchObject({ verdict: 'not_measured' });
    });

    it('reports a failed forget as failed', () => {
      expect(
        actionOutcomeOf(forget({ state: 'failed', message: 'The ghost came back.' })),
      ).toMatchObject({ verdict: 'failed', detail: 'The ghost came back.' });
    });
  });

  describe('slot_state_reset', () => {
    const reset = (overrides: Partial<Action> = {}) =>
      action({
        kind: 'slot_state_reset',
        findingKey: 'slotreset:r1:p1:a:b',
        title: 'Clear stale slot flags on 10.0.0.2:6379',
        payload: {
          replicaId: 'r1',
          replicaAddress: '10.0.0.2:6379',
          primaryId: 'p1',
          primaryAddress: '10.0.0.1:6379',
          slots: [42],
        },
        result: {
          nodes: [{ ...node('n1', 'done'), before: '42', after: null }],
          verified: true,
          warnings: [],
        },
        ...overrides,
      });

    it('counts a verified reset as improved: no flags were left right after', () => {
      expect(actionOutcomeOf(reset())).toMatchObject({
        kind: 'slot_state_reset',
        verdict: 'improved',
        detail: 'Cleared the stale slot flags on 10.0.0.2:6379; none were left right after.',
      });
    });

    it('does not credit a reset found in place after a restart, without its own check', () => {
      expect(
        actionOutcomeOf(reset({ result: { nodes: [], verified: false, warnings: [] } })),
      ).toMatchObject({
        verdict: 'not_measured',
        detail:
          "The run was finished after an interruption: 10.0.0.2:6379 no longer flags the slots, but the run's own check did not run.",
      });
    });

    it('reports a failed reset as failed', () => {
      expect(
        actionOutcomeOf(
          reset({ state: 'failed', message: 'NOREPLICAS Not enough good replicas to write.' }),
        ),
      ).toMatchObject({
        verdict: 'failed',
        detail: 'NOREPLICAS Not enough good replicas to write.',
      });
    });
  });

  describe('primary_demote', () => {
    const demote = (message: string, overrides: Partial<Action> = {}) =>
      action({
        kind: 'primary_demote',
        findingKey: 'demote:e1:o1:a',
        title: 'Make 10.0.0.2:6379 a replica of 10.0.0.8:6379',
        payload: {
          nodeId: 'e1',
          address: '10.0.0.2:6379',
          ownerId: 'o1',
          ownerAddress: '10.0.0.8:6379',
          shardId: 'shard-1',
          nodeEpoch: 1,
          ownerEpoch: 8,
        },
        result: {
          nodes: [
            {
              ...node('e1', 'done'),
              message,
              before: 'primary with no slots',
              after: 'replica of 10.0.0.8:6379',
            },
          ],
          verified: true,
          warnings: [],
        },
        ...overrides,
      });

    it('counts a node verified as a replica of the owner as improved', () => {
      expect(actionOutcomeOf(demote('Following 10.0.0.8:6379, in sync.'))).toMatchObject({
        kind: 'primary_demote',
        verdict: 'improved',
        detail: 'Made 10.0.0.2:6379 a replica of 10.0.0.8:6379; it was in sync right after.',
      });
    });

    it('counts a replica still syncing a minute later as improved too', () => {
      expect(actionOutcomeOf(demote('Following 10.0.0.8:6379, still syncing.'))).toMatchObject({
        verdict: 'improved',
        detail:
          'Made 10.0.0.2:6379 a replica of 10.0.0.8:6379; it was still syncing a minute later.',
      });
    });

    it('does not credit a run that did not see the node follow the owner', () => {
      expect(
        actionOutcomeOf(demote('', { result: { nodes: [], verified: false, warnings: [] } })),
      ).toMatchObject({
        verdict: 'not_measured',
        detail:
          'The run did not confirm that 10.0.0.2:6379 follows 10.0.0.8:6379: it was finished after an interruption, or the node did not show as a replica within a minute.',
      });
    });

    it('reports a refused command as failed with the server message', () => {
      const refusal = 'ERR To set a master the node must be empty and without assigned slots.';
      expect(actionOutcomeOf(demote('', { state: 'failed', message: refusal }))).toMatchObject({
        verdict: 'failed',
        detail: refusal,
      });
    });
  });

  describe('bgsave_retry', () => {
    const retry = (overrides: Partial<Action> = {}) =>
      action({
        kind: 'bgsave_retry',
        findingKey: 'bgsave:10.0.0.3:6379:r1:1700000000:1',
        title: 'Retry the snapshot on 10.0.0.3:6379',
        payload: {
          address: '10.0.0.3:6379',
          runId: 'r1',
          since: 1_000,
          lastSaveAt: 1_700_000_000,
          attempt: 1,
        },
        result: {
          nodes: [
            {
              ...node('10.0.0.3:6379', 'done'),
              message: 'Snapshot saved in 7 s; writes are accepted again.',
              after: 'snapshot saved, writes accepted',
            },
          ],
          verified: true,
          warnings: [],
        },
        endedAt: 1_000 + 12 * 60_000,
        ...overrides,
      });

    it('counts a snapshot the run saw succeed as improved, with how long writes were refused', () => {
      expect(actionOutcomeOf(retry())).toMatchObject({
        kind: 'bgsave_retry',
        verdict: 'improved',
        detail:
          'A snapshot on 10.0.0.3:6379 succeeded and writes are accepted again, about 12 minutes after BetterDB first read the failed snapshot.',
      });
    });

    it('says a replica no longer stops on the writes of its primary', () => {
      const replica = retry();
      replica.payload = {
        ...(replica.payload as BgsaveRetryPayload),
        address: '10.0.0.6:6379',
        primaryAddress: '10.0.0.3:6379',
      };
      expect(actionOutcomeOf(replica)).toMatchObject({
        verdict: 'improved',
        detail:
          'A snapshot on 10.0.0.6:6379 succeeded, so it no longer stops on the writes of 10.0.0.3:6379.',
      });
    });

    it('does not measure a snapshot the run left running', () => {
      const left = retry({ state: 'failed', message: 'The change could not be verified.' });
      left.result!.verified = false;
      left.result!.nodes[0].message =
        'BGSAVE started; still saving after 2 minutes; BetterDB stops watching so other actions can run, and the next check reads how it ended.';
      expect(actionOutcomeOf(left)).toMatchObject({
        verdict: 'not_measured',
        detail:
          'BGSAVE started a snapshot on 10.0.0.3:6379 that was still running when the run stopped watching after 2 minutes, so how it ended is not part of this record.',
      });
    });

    it('does not credit a run finished after an interruption', () => {
      expect(
        actionOutcomeOf(retry({ result: { nodes: [], verified: false, warnings: [] } })),
      ).toMatchObject({ verdict: 'not_measured' });
    });

    it('reports a snapshot that failed again as failed with its message', () => {
      const message =
        "10.0.0.3:6379: The snapshot failed again; check the node's log and its disk.";
      expect(actionOutcomeOf(retry({ state: 'failed', message }))).toMatchObject({
        verdict: 'failed',
        detail: message,
      });
    });
  });

  it('maps every field of a config change that ran, never as improved', () => {
    expect(actionOutcomeOf(action())).toEqual({
      id: 'action:act:1',
      source: 'action',
      sourceId: 'act:1',
      connectionId: 'seed',
      kind: 'config_change',
      title: 'Set latency-monitor-threshold to 100 on 10.0.0.3:6379',
      detail: 'Set on 1 node; values now match.',
      trigger: 'approved',
      actor: { userId: 'u1', email: 'admin@example.com', via: 'session' },
      startedAt: NOW - 60_000,
      endedAt: NOW - 30_000,
      verifiedAt: NOW - 30_000,
      verdict: 'not_measured',
      metric: null,
      revertedBySourceId: null,
      link: '/actions?id=act%3A1',
    });
  });

  it('counts the nodes that were set', () => {
    const result = {
      nodes: [node('n2', 'done'), node('n5', 'done'), node('n6', 'skipped')],
      verified: true,
      warnings: [],
    };
    expect(actionOutcomeOf(action({ result }))?.detail).toBe('Set on 2 nodes; values now match.');
  });

  it('does not claim a change when every node already had the value', () => {
    const result = { nodes: [node('n2', 'skipped')], verified: true, warnings: [] };
    expect(actionOutcomeOf(action({ result }))?.detail).toBe(
      'Every node already had the value; nothing was changed.',
    );
  });

  it('counts a node that was sent the command when the run was found in place after a restart', () => {
    const sent = { ...node('n2', 'maybe_sent'), before: '0', after: null };
    const result = { nodes: [sent, node('n5', 'skipped')], verified: true, warnings: [] };
    expect(actionOutcomeOf(action({ result }))?.detail).toBe('Set on 1 node; values now match.');
  });

  it('says a stuck migration stopped for a cancel', () => {
    expect(
      actionOutcomeOf(
        action({
          kind: 'migration_cancel',
          payload: { sourceNodeId: 'n1', sourceAddress: 'a', jobNames: ['j'], slotRanges: [] },
        }),
      ),
    ).toMatchObject({
      kind: 'migration_cancel',
      verdict: 'not_measured',
      detail: 'The stuck migration stopped.',
    });
  });

  it('is pending while it runs and failed with its message when it failed', () => {
    expect(
      actionOutcomeOf(action({ state: 'running', endedAt: null, message: null })),
    ).toMatchObject({
      verdict: 'pending',
      detail: 'In progress.',
      verifiedAt: null,
    });
    expect(
      actionOutcomeOf(action({ state: 'failed', message: '10.0.0.3:6379: ERR refused' })),
    ).toMatchObject({ verdict: 'failed', detail: '10.0.0.3:6379: ERR refused', verifiedAt: null });
  });

  it('is reverted once its revert ran', () => {
    expect(actionOutcomeOf(action({ revertedBy: 'act:2' }))).toMatchObject({
      verdict: 'reverted',
      detail: 'Reverted.',
      revertedBySourceId: 'act:2',
    });
  });

  it('leaves out actions that never started, and reverts', () => {
    expect(actionOutcomeOf(action({ state: 'rejected', startedAt: null }))).toBeNull();
    expect(actionOutcomeOf(action({ state: 'expired', startedAt: null }))).toBeNull();
    expect(actionOutcomeOf(action({ revertOf: 'act:0' }))).toBeNull();
  });
});
