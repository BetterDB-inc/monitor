import {
  ACTION_APPROVED_TTL_MS,
  ACTION_RUNNING_STALE_MS,
  type Action,
  type ActionNodeResult,
} from '@betterdb/shared';
import type { ActivityService } from '@app/activity/activity.service';
import {
  ACTION_END_ATTEMPTS,
  ACTION_SHUTDOWN_WAIT_MS,
  ActionRunnerService,
} from '../action-runner.service';
import { newAction } from '../actions.service';
import { ACTION_SENDING_NOTE, type ActionRunContext } from '../action-kind';
import { draft, kit, type Kit } from './action-test-kit';

async function approved(k: Kit, findingKey = 'config:p', approvedAt = Date.now()): Promise<Action> {
  const action = await k.storage.createActionIfNoneOpen(
    newAction('seed', 'config_set', draft(findingKey), 'approve', 1_000),
  );
  return (await k.storage.transitionAction(action!.id, ['proposed'], {
    state: 'approved',
    approvedAt,
    approvedBy: { source: 'ui', userId: 'u1', email: 'a@b.c', via: 'session', tokenId: null },
  })) as Action;
}

function runner(k: Kit) {
  return new ActionRunnerService(k.storage, k.service, k.activity as unknown as ActivityService);
}

const node = (status: ActionNodeResult['status']): ActionNodeResult => ({
  nodeId: 'n1',
  address: '10.0.0.1:6379',
  status,
  message: status === 'done' ? null : 'refused',
  before: 'no',
  after: status === 'done' ? 'yes' : null,
  at: 1,
});

const activityNames = (k: Kit) =>
  k.activity.record.mock.calls.map(([input]) => [input.action, input.actor.userId]);

describe('ActionRunnerService', () => {
  it('runs an approved action, notes node results as they come, and records start and end', async () => {
    const k = await kit();
    const action = await approved(k);
    let seenWhileRunning: Action | null = null;
    k.handlers[0].execute.mockImplementation(async (running: Action, context: ActionRunContext) => {
      await context.note(node('done'));
      seenWhileRunning = await k.storage.getAction(running.id);
      return { nodes: [node('done')], verified: true, warnings: [] };
    });
    await runner(k).tick();
    expect(seenWhileRunning).toMatchObject({ state: 'running', result: { nodes: [node('done')] } });
    expect(await k.storage.getNodeLockHolders(['n1'])).toEqual({});
    expect(await k.storage.getAction(action.id)).toMatchObject({
      state: 'succeeded',
      message: 'Done and verified.',
      result: { verified: true },
    });
    expect((await k.storage.getAction(action.id))?.gateDecisions).toHaveLength(1);
    expect(activityNames(k)).toEqual([
      ['action.start', 'system:actions'],
      ['action.end', 'system:actions'],
    ]);
    expect(k.activity.record.mock.calls[1][0].details).toMatchObject({ state: 'succeeded' });
  });

  it('marks the original reverted when a revert run changes a node', async () => {
    const k = await kit();
    const original = await approved(k, 'config:orig');
    await k.storage.transitionAction(original.id, ['approved'], { state: 'running', startedAt: 1 });
    await k.storage.transitionAction(original.id, ['running'], { state: 'succeeded' });
    const revert = await k.storage.createActionIfNoneOpen({
      ...newAction(
        'seed',
        'config_set',
        draft(`revert:${original.id}`),
        'approve',
        Date.now(),
        original.id,
      ),
    });
    await k.storage.transitionAction(revert!.id, ['proposed'], {
      state: 'approved',
      approvedAt: Date.now(),
    });
    k.handlers[0].execute.mockResolvedValue({
      nodes: [node('done')],
      verified: true,
      warnings: [],
    });
    await runner(k).tick();
    expect((await k.storage.getAction(original.id))?.revertedBy).toBe(revert!.id);
  });

  it('holds the node locks while it runs', async () => {
    const k = await kit();
    await approved(k);
    k.handlers[0].execute.mockImplementation(async () => {
      expect(await k.storage.getNodeLockHolders(['n1', 'n2'])).toEqual({
        n1: expect.stringMatching(/^act:/),
        n2: expect.stringMatching(/^act:/),
      });
      return { nodes: [], verified: true, warnings: [] };
    });
    await runner(k).tick();
    expect(k.handlers[0].execute).toHaveBeenCalledTimes(1);
  });

  it('ends failed when it does not verify, naming the node', async () => {
    const k = await kit();
    const action = await approved(k);
    k.handlers[0].execute.mockResolvedValue({
      nodes: [node('failed')],
      verified: false,
      warnings: [],
    });
    await runner(k).tick();
    expect(await k.storage.getAction(action.id)).toMatchObject({
      state: 'failed',
      message: '10.0.0.1:6379: refused',
    });
  });

  it('turns a thrown execute into failed with the error text, keeping the noted nodes', async () => {
    const k = await kit();
    const action = await approved(k);
    k.handlers[0].execute.mockImplementation(async (_action: Action, context: ActionRunContext) => {
      await context.note(node('done'));
      throw new Error('x'.repeat(800));
    });
    await runner(k).tick();
    const stored = await k.storage.getAction(action.id);
    expect(stored?.state).toBe('failed');
    expect(stored?.message).toHaveLength(500);
    expect(stored?.result?.nodes).toEqual([node('done')]);
  });

  it('leaves a blocked action approved, then ends it blocked after the TTL', async () => {
    const k = await kit();
    k.cluster.readPlacementNodeFacts.mockResolvedValue({
      nodes: [
        { id: 'n1', state: 'failed' },
        { id: 'n2', state: 'healthy' },
      ],
      clusterStateOk: true,
    });
    const action = await approved(k);
    await runner(k).tick();
    const waiting = await k.storage.getAction(action.id);
    expect(waiting?.state).toBe('approved');
    expect(waiting?.gateDecisions[0].blockers[0].kind).toBe('unhealthy_node');
    expect(k.handlers[0].execute).not.toHaveBeenCalled();

    await runner(k).tick(Date.now() + ACTION_APPROVED_TTL_MS + 1);
    expect(await k.storage.getAction(action.id)).toMatchObject({
      state: 'blocked',
      message: 'Node n1 cannot be reached or is failing.',
    });
    expect(k.activity.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'action.end',
        details: expect.objectContaining({ state: 'blocked' }),
      }),
    );
    expect(k.handlers[0].execute).not.toHaveBeenCalled();
  });

  it('expires an approved action whose finding is gone', async () => {
    const k = await kit();
    k.handlers[0].validate.mockResolvedValue([{ kind: 'stale', detail: 'Gone.' }]);
    const action = await approved(k);
    await runner(k).tick();
    expect(await k.storage.getAction(action.id)).toMatchObject({
      state: 'expired',
      message: 'Gone.',
    });
    expect(k.activity.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'action.end',
        details: expect.objectContaining({ state: 'expired' }),
      }),
    );
    expect(k.handlers[0].execute).not.toHaveBeenCalled();
  });

  it('does not run when it loses the start', async () => {
    const k = await kit();
    const action = await approved(k);
    const transition = k.storage.transitionAction.bind(k.storage);
    jest
      .spyOn(k.storage, 'transitionAction')
      .mockImplementation(async (id, from, patch) =>
        patch.state === 'running' ? null : transition(id, from, patch),
      );
    await runner(k).tick();
    expect(k.handlers[0].execute).not.toHaveBeenCalled();
    expect((await k.storage.getAction(action.id))?.state).toBe('approved');
    expect(k.activity.record).not.toHaveBeenCalled();
  });

  it('runs one action per tick', async () => {
    const k = await kit();
    await approved(k, 'a', Date.now() - 2);
    await approved(k, 'b', Date.now() - 1);
    await runner(k).tick(Date.now());
    expect(k.handlers[0].execute).toHaveBeenCalledTimes(1);
  });

  it.each<[string, boolean | null, string, string]>([
    ['in place', true, 'succeeded', 'Finished after a restart; the change is in place.'],
    [
      'not in place',
      false,
      'failed',
      'Interrupted by a restart; the change is not fully in place.',
    ],
    [
      'unreadable',
      null,
      'failed',
      'Interrupted by a restart; could not confirm whether the change is in place.',
    ],
  ])(
    'recovers a stale running action whose change is %s, sending nothing',
    async (_name, inPlace, state, message) => {
      const k = await kit();
      const action = await approved(k);
      await k.storage.transitionAction(action.id, ['approved'], {
        state: 'running',
        startedAt: Date.now() - ACTION_RUNNING_STALE_MS - 1,
        result: { nodes: [node('done')], verified: false, warnings: [] },
      });
      k.handlers[0].inPlace.mockResolvedValue(inPlace);
      await runner(k).tick();
      expect(await k.storage.getAction(action.id)).toMatchObject({
        state,
        message,
        result: { nodes: [node('done')] },
      });
      expect(k.handlers[0].execute).not.toHaveBeenCalled();
      expect(activityNames(k)).toEqual([['action.end', 'system:actions']]);
    },
  );

  it('does not call an interrupted run done when no command was recorded, even if the problem is gone', async () => {
    const k = await kit();
    const action = await approved(k);
    await k.storage.transitionAction(action.id, ['approved'], {
      state: 'running',
      startedAt: Date.now() - ACTION_RUNNING_STALE_MS - 1,
    });
    k.handlers[0].inPlace.mockResolvedValue(true);
    k.handlers[0].validate.mockResolvedValue([{ kind: 'stale', detail: 'moving again' }]);
    await runner(k).tick();
    expect(await k.storage.getAction(action.id)).toMatchObject({
      state: 'failed',
      message: 'Interrupted by a restart; no command is recorded as sent.',
    });
    expect(k.handlers[0].execute).not.toHaveBeenCalled();
  });

  it('does not credit a command when only the note written before it was stored', async () => {
    const k = await kit();
    const action = await approved(k);
    const sending = { ...node('maybe_sent'), message: ACTION_SENDING_NOTE };
    await k.storage.transitionAction(action.id, ['approved'], {
      state: 'running',
      startedAt: Date.now() - ACTION_RUNNING_STALE_MS - 1,
      result: { nodes: [sending], verified: false, warnings: [] },
    });
    k.handlers[0].inPlace.mockResolvedValue(true);
    await runner(k).tick();
    expect(await k.storage.getAction(action.id)).toMatchObject({
      state: 'failed',
      message:
        'Interrupted by a restart while the command was going out. The change is in place, but it is not recorded whether this command did it.',
    });
  });

  it('ends an interrupted run done when a command that got no answer left the change in place', async () => {
    const k = await kit();
    const action = await approved(k);
    await k.storage.transitionAction(action.id, ['approved'], {
      state: 'running',
      startedAt: Date.now() - ACTION_RUNNING_STALE_MS - 1,
      result: { nodes: [node('maybe_sent')], verified: false, warnings: [] },
    });
    k.handlers[0].inPlace.mockResolvedValue(true);
    await runner(k).tick();
    expect((await k.storage.getAction(action.id))?.state).toBe('succeeded');
  });

  it.each<[string, ActionNodeResult[], string]>([
    [
      'a skipped node and the note for the next',
      [
        { ...node('done'), nodeId: 'n0', status: 'skipped', after: 'no' },
        { ...node('maybe_sent'), message: ACTION_SENDING_NOTE },
      ],
      'failed',
    ],
    [
      'a node set but not read back',
      [
        {
          ...node('done'),
          status: 'failed',
          message: 'Could not read the value back.',
          after: null,
        },
      ],
      'succeeded',
    ],
    [
      'a node that refused the change',
      [{ ...node('done'), status: 'failed', message: 'ERR refused', after: 'no' }],
      'failed',
    ],
  ])('judges what was sent from %s', async (_name, nodes, state) => {
    const k = await kit();
    const action = await approved(k);
    await k.storage.transitionAction(action.id, ['approved'], {
      state: 'running',
      startedAt: Date.now() - ACTION_RUNNING_STALE_MS - 1,
      result: { nodes, verified: false, warnings: [] },
    });
    k.handlers[0].inPlace.mockResolvedValue(true);
    await runner(k).tick();
    expect((await k.storage.getAction(action.id))?.state).toBe(state);
  });

  it('keeps going when one action cannot be handled', async () => {
    const k = await kit();
    const broken = await approved(k, 'config:a', Date.now() - 2);
    const fine = await approved(k, 'config:b', Date.now() - 1);
    const gate = k.service.gateFor.bind(k.service);
    jest.spyOn(k.service, 'gateFor').mockImplementation(async (action, handler, options) => {
      if (action.id === broken.id) throw new Error('boom');
      return gate(action, handler, options);
    });
    await runner(k).tick();
    expect((await k.storage.getAction(fine.id))?.state).toBe('succeeded');
    expect((await k.storage.getAction(broken.id))?.state).toBe('approved');
  });

  it('keeps one result per node when a node is noted twice', async () => {
    const k = await kit();
    const action = await approved(k);
    k.handlers[0].execute.mockImplementation(
      async (_running: Action, context: ActionRunContext) => {
        await context.note(node('maybe_sent'));
        await context.note(node('done'));
        return { nodes: [node('done')], verified: false, warnings: [] };
      },
    );
    const seen: Array<ActionNodeResult[] | undefined> = [];
    const transition = k.storage.transitionAction.bind(k.storage);
    jest.spyOn(k.storage, 'transitionAction').mockImplementation(async (id, from, patch) => {
      if (patch.state === 'running' && patch.result) seen.push(patch.result.nodes);
      return transition(id, from, patch);
    });
    await runner(k).tick();
    expect(seen).toEqual([[node('maybe_sent')], [node('done')]]);
    expect((await k.storage.getAction(action.id))?.state).toBe('failed');
  });

  it('does not read proposals, which it never acts on', async () => {
    const k = await kit();
    await k.storage.createActionIfNoneOpen(
      newAction('seed', 'config_set', draft('config:waiting'), 'approve', 1_000),
    );
    const list = jest.spyOn(k.storage, 'listActions');
    const open = jest.spyOn(k.storage, 'listOpenActions');
    await runner(k).tick();
    expect(open).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledWith(
      null,
      expect.objectContaining({ states: ['approved', 'running'] }),
    );
    expect(k.handlers[0].execute).not.toHaveBeenCalled();
  });

  it('leaves a run alone when it noted progress while recovery was checking it', async () => {
    const k = await kit();
    const action = await approved(k);
    await k.storage.transitionAction(action.id, ['approved'], {
      state: 'running',
      startedAt: Date.now() - ACTION_RUNNING_STALE_MS - 1,
      result: { nodes: [node('maybe_sent')], verified: false, warnings: [] },
    });
    k.handlers[0].inPlace.mockImplementation(async () => {
      await k.storage.transitionAction(action.id, ['running'], {
        state: 'running',
        result: { nodes: [{ ...node('done'), at: Date.now() }], verified: false, warnings: [] },
      });
      return true;
    });
    await runner(k).tick();
    expect((await k.storage.getAction(action.id))?.state).toBe('running');
    expect(k.activity.record).not.toHaveBeenCalled();
  });

  it('starts nothing in Observe, even an approval that slipped past the sweep, but runs a revert', async () => {
    const k = await kit();
    const action = await approved(k, 'config:a');
    await k.storage.saveActionMode('seed', 'config_set', 'observe', 1);
    await runner(k).tick();
    expect(await k.storage.getAction(action.id)).toMatchObject({
      state: 'expired',
      message: 'The mode was set to Observe.',
    });
    expect(k.handlers[0].execute).not.toHaveBeenCalled();

    const revert = await k.storage.createActionIfNoneOpen(
      newAction('seed', 'config_set', draft('revert:act:0'), 'approve', Date.now(), 'act:0'),
    );
    await k.storage.transitionAction(revert!.id, ['proposed'], {
      state: 'approved',
      approvedAt: Date.now(),
    });
    await runner(k).tick();
    expect((await k.storage.getAction(revert!.id))?.state).toBe('succeeded');
  });

  it('reads every page of approved and running actions', async () => {
    const k = await kit();
    const first = await approved(k, 'config:a', Date.now() - 2);
    const list = k.storage.listActions.bind(k.storage);
    jest
      .spyOn(k.storage, 'listActions')
      .mockImplementation(async (connectionId, params) =>
        params.cursor
          ? list(connectionId, { ...params, cursor: undefined })
          : { items: [], nextCursor: 'next' },
      );
    await runner(k).tick();
    expect((await k.storage.getAction(first.id))?.state).toBe('succeeded');
  });

  it('fails an interrupted run when the check throws', async () => {
    const k = await kit();
    const action = await approved(k);
    await k.storage.transitionAction(action.id, ['approved'], {
      state: 'running',
      startedAt: Date.now() - ACTION_RUNNING_STALE_MS - 1,
      result: { nodes: [node('done')], verified: false, warnings: [] },
    });
    k.handlers[0].inPlace.mockRejectedValue(new Error('down'));
    await runner(k).tick();
    expect((await k.storage.getAction(action.id))?.state).toBe('failed');
  });

  it('keeps a verified run verified when storing its end fails once', async () => {
    const k = await kit();
    const action = await approved(k);
    k.handlers[0].execute.mockResolvedValue({
      nodes: [node('done')],
      verified: true,
      warnings: [],
    });
    const transition = k.storage.transitionAction.bind(k.storage);
    let failures = 1;
    jest.spyOn(k.storage, 'transitionAction').mockImplementation(async (id, from, patch) => {
      if (patch.state === 'succeeded' && failures-- > 0) throw new Error('database is locked');
      return transition(id, from, patch);
    });
    const run = runner(k);
    run.sleep = jest.fn().mockResolvedValue(undefined);
    await run.tick();
    expect(await k.storage.getAction(action.id)).toMatchObject({
      state: 'succeeded',
      result: { verified: true },
    });
    expect(run.sleep).toHaveBeenCalledTimes(1);
  });

  it('leaves a run for recovery when its end cannot be stored, never recording it failed', async () => {
    const k = await kit();
    const action = await approved(k);
    k.handlers[0].execute.mockResolvedValue({
      nodes: [node('done')],
      verified: true,
      warnings: [],
    });
    const transition = k.storage.transitionAction.bind(k.storage);
    jest.spyOn(k.storage, 'transitionAction').mockImplementation(async (id, from, patch) => {
      if (patch.state === 'succeeded' || patch.state === 'failed') {
        throw new Error('database is locked');
      }
      return transition(id, from, patch);
    });
    const run = runner(k);
    run.sleep = jest.fn().mockResolvedValue(undefined);
    await run.tick();
    expect((await k.storage.getAction(action.id))?.state).toBe('running');
    expect(run.sleep).toHaveBeenCalledTimes(ACTION_END_ATTEMPTS - 1);
  });

  it('runs an allowed action even when it was approved longer ago than the TTL', async () => {
    const k = await kit();
    const action = await approved(k, 'config:p', Date.now() - ACTION_APPROVED_TTL_MS - 60_000);
    await runner(k).tick();
    expect(k.handlers[0].execute).toHaveBeenCalledTimes(1);
    expect((await k.storage.getAction(action.id))?.state).toBe('succeeded');
  });

  it('does not recover a long run that is still noting node results', async () => {
    const k = await kit();
    const action = await approved(k);
    await k.storage.transitionAction(action.id, ['approved'], {
      state: 'running',
      startedAt: Date.now() - ACTION_RUNNING_STALE_MS - 60_000,
      result: {
        nodes: [{ ...node('done'), at: Date.now() - 10_000 }],
        verified: false,
        warnings: [],
      },
    });
    await runner(k).tick();
    expect((await k.storage.getAction(action.id))?.state).toBe('running');
    expect(k.handlers[0].inPlace).not.toHaveBeenCalled();
  });

  it('appends a blocked gate only when the blockers change', async () => {
    const k = await kit();
    k.cluster.readPlacementNodeFacts.mockResolvedValue({
      nodes: [
        { id: 'n1', state: 'failed' },
        { id: 'n2', state: 'healthy' },
      ],
      clusterStateOk: true,
    });
    const action = await approved(k);
    const run = runner(k);
    await run.tick();
    await run.tick();
    await run.tick();
    expect((await k.storage.getAction(action.id))?.gateDecisions).toHaveLength(1);
    k.cluster.readPlacementNodeFacts.mockResolvedValue({
      nodes: [
        { id: 'n1', state: 'healthy' },
        { id: 'n2', state: 'failed' },
      ],
      clusterStateOk: true,
    });
    await run.tick();
    expect((await k.storage.getAction(action.id))?.gateDecisions).toHaveLength(2);
  });

  it('leaves a recent running action alone', async () => {
    const k = await kit();
    const action = await approved(k);
    await k.storage.transitionAction(action.id, ['approved'], {
      state: 'running',
      startedAt: Date.now(),
    });
    await runner(k).tick();
    expect((await k.storage.getAction(action.id))?.state).toBe('running');
  });

  it('frees orphaned action locks at most once a minute', async () => {
    const k = await kit();
    const free = jest.spyOn(k.storage, 'freeOrphanedActionLocks');
    const run = runner(k);
    const now = Date.now();
    await run.tick(now);
    await run.tick(now + 5_000);
    await run.tick(now + 61_000);
    expect(free).toHaveBeenCalledTimes(2);
  });

  it('stops sending when another instance ended the action mid-run', async () => {
    const k = await kit();
    const action = await approved(k);
    k.handlers[0].execute.mockImplementation(
      async (_running: Action, context: ActionRunContext) => {
        await k.storage.transitionAction(action.id, ['running'], { state: 'failed' });
        await context.note(node('done'));
        return { nodes: [], verified: true, warnings: [] };
      },
    );
    await runner(k).tick();
    expect((await k.storage.getAction(action.id))?.state).toBe('failed');
  });

  describe('shutdown', () => {
    const verified = { nodes: [node('done')], verified: true, warnings: [] };
    const deferred = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    };
    const flush = async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    };

    afterEach(() => {
      jest.useRealTimers();
    });

    it('waits for the running action to end before it stops', async () => {
      const k = await kit();
      const action = await approved(k);
      const gate = deferred<typeof verified>();
      const entered = deferred<void>();
      k.handlers[0].execute.mockImplementation(() => {
        entered.resolve();
        return gate.promise;
      });
      const run = runner(k);
      const ticking = run.tick();
      await entered.promise;
      let stopped = false;
      const destroy = run.onModuleDestroy().then(() => {
        stopped = true;
      });
      await flush();
      expect(stopped).toBe(false);
      gate.resolve(verified);
      await destroy;
      await ticking;
      expect((await k.storage.getAction(action.id))?.state).toBe('succeeded');
      expect(activityNames(k)).toEqual([
        ['action.start', 'system:actions'],
        ['action.end', 'system:actions'],
      ]);
    });

    it('starts no approved action once stopping', async () => {
      const k = await kit();
      const first = await approved(k, 'config:a', 1);
      const second = await approved(k, 'config:b', 2);
      const gate = deferred<typeof verified>();
      const entered = deferred<void>();
      k.handlers[0].execute.mockImplementation(() => {
        entered.resolve();
        return gate.promise;
      });
      const run = runner(k);
      void run.tick();
      await entered.promise;
      const destroy = run.onModuleDestroy();
      gate.resolve(verified);
      await destroy;
      await run.tick();
      expect((await k.storage.getAction(first.id))?.state).toBe('succeeded');
      expect((await k.storage.getAction(second.id))?.state).toBe('approved');
      expect(k.handlers[0].execute).toHaveBeenCalledTimes(1);
    });

    it('does not start the next tick after destroy', async () => {
      const k = await kit();
      const action = await approved(k);
      const run = runner(k);
      await run.onModuleDestroy();
      await run.tick();
      expect(k.handlers[0].execute).not.toHaveBeenCalled();
      expect((await k.storage.getAction(action.id))?.state).toBe('approved');
    });

    it('gives up after ACTION_SHUTDOWN_WAIT_MS and leaves the run to recovery', async () => {
      const k = await kit();
      const action = await approved(k);
      const entered = deferred<void>();
      k.handlers[0].execute.mockImplementation(() => {
        entered.resolve();
        return new Promise(() => undefined);
      });
      const run = runner(k);
      const warn = jest.spyOn(run['logger'], 'warn').mockImplementation(() => undefined);
      void run.tick();
      await entered.promise;
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      const destroy = run.onModuleDestroy();
      await jest.advanceTimersByTimeAsync(ACTION_SHUTDOWN_WAIT_MS);
      await destroy;
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(action.id));
      expect((await k.storage.getAction(action.id))?.state).toBe('running');
    });

    it('passes stopping() to the kind', async () => {
      const k = await kit();
      await approved(k);
      const gate = deferred<typeof verified>();
      const entered = deferred<ActionRunContext>();
      k.handlers[0].execute.mockImplementation((_action: Action, context: ActionRunContext) => {
        entered.resolve(context);
        return gate.promise;
      });
      const run = runner(k);
      void run.tick();
      const context = await entered.promise;
      expect(context.stopping?.()).toBe(false);
      const destroy = run.onModuleDestroy();
      expect(context.stopping?.()).toBe(true);
      gate.resolve(verified);
      await destroy;
    });
  });
});
