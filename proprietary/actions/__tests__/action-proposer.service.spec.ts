import type { Logger } from '@nestjs/common';
import { ACTION_PROPOSAL_TTL_MS } from '@betterdb/shared';
import { ActionProposerService } from '../action-proposer.service';
import { ACTION_IGNORED_MESSAGE, newAction } from '../actions.service';
import { draft, kit, type Kit } from './action-test-kit';

function proposer(k: Kit, connections = [{ id: 'seed', isConnected: true }]) {
  return new ActionProposerService(k.storage, k.service, { list: () => connections });
}

async function stored(k: Kit) {
  return (await k.storage.listActions('seed', {})).items;
}

describe('ActionProposerService', () => {
  it('starts no pass and no Auto approval once stopping', async () => {
    const k = await kit();
    k.handlers[0].discover.mockResolvedValue([draft('config:p')]);
    const run = proposer(k);
    await run.onModuleDestroy();
    await run.tick(1_000);
    expect(k.handlers[0].discover).not.toHaveBeenCalled();
    expect(await stored(k)).toHaveLength(0);
  });

  it('proposes once per finding, with the effective mode', async () => {
    const k = await kit();
    k.handlers[0].discover.mockResolvedValue([draft('config:p')]);
    const run = proposer(k);
    await run.tick(1_000);
    await run.tick(2_000);
    const actions = await stored(k);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      state: 'proposed',
      proposedBy: 'system',
      modeAtCreation: 'recommend',
      findingKey: 'config:p',
      gateDecisions: [],
      expiresAt: 1_000 + ACTION_PROPOSAL_TTL_MS,
    });
    expect(actions[0].id).toMatch(/^act:[0-9a-f-]{36}$/);
  });

  it('does not store a draft that a fresh check already finds gone', async () => {
    const k = await kit();
    k.handlers[0].discover.mockResolvedValue([draft('config:p')]);
    k.handlers[0].validate.mockResolvedValue([{ kind: 'stale', detail: 'gone' }]);
    const run = proposer(k);
    await run.tick(1_000);
    expect(await stored(k)).toHaveLength(0);
    k.handlers[0].validate.mockRejectedValue(new Error('down'));
    await run.tick(2_000);
    expect(await stored(k)).toHaveLength(1);
  });

  it('does not check a draft again once its proposal is open', async () => {
    const k = await kit();
    k.handlers[0].discover.mockResolvedValue([draft('config:p')]);
    const run = proposer(k);
    await run.tick(1_000);
    k.handlers[0].validate.mockClear();
    await run.tick(2_000);
    expect(k.handlers[0].validate).not.toHaveBeenCalled();
    expect(await stored(k)).toHaveLength(1);
  });

  it('expires a proposal when its finding disappears, but not when discover throws', async () => {
    const k = await kit();
    k.handlers[0].discover.mockResolvedValue([draft('config:p')]);
    const run = proposer(k);
    await run.tick(1_000);
    k.handlers[0].discover.mockRejectedValue(new Error('down'));
    await run.tick(2_000);
    expect((await stored(k))[0].state).toBe('proposed');
    k.handlers[0].discover.mockResolvedValue([]);
    k.handlers[0].validate.mockResolvedValue([{ kind: 'stale', detail: 'gone' }]);
    await run.tick(3_000);
    expect((await stored(k))[0]).toMatchObject({
      state: 'expired',
      message: 'The problem is no longer present.',
    });
  });

  it('keeps a proposal missing from discovery while a fresh check still finds the problem', async () => {
    const k = await kit();
    k.handlers[0].discover.mockResolvedValue([draft('config:p')]);
    const run = proposer(k);
    await run.tick(1_000);
    k.handlers[0].discover.mockResolvedValue([]);
    k.handlers[0].validate.mockResolvedValue([]);
    await run.tick(2_000);
    k.handlers[0].validate.mockRejectedValue(new Error('down'));
    await run.tick(3_000);
    expect((await stored(k))[0].state).toBe('proposed');
  });

  it('expires a proposal nobody decided in time', async () => {
    const k = await kit();
    k.handlers[0].discover.mockResolvedValue([draft('config:p')]);
    const run = proposer(k);
    await run.tick(1_000);
    await run.tick(1_000 + ACTION_PROPOSAL_TTL_MS);
    const actions = await stored(k);
    expect(actions.find((each) => each.state === 'expired')?.message).toBe(
      'Nobody decided in time.',
    );
  });

  it('does not propose a finding again within 7 days of a rejection', async () => {
    const k = await kit();
    k.handlers[0].discover.mockResolvedValue([draft('config:p')]);
    const run = proposer(k);
    const now = Date.now();
    await run.tick(now);
    const [first] = await stored(k);
    await k.storage.transitionAction(first.id, ['proposed'], { state: 'rejected' });
    await run.tick(now + 1_000);
    expect(await stored(k)).toHaveLength(1);
    await run.tick(now + 8 * 24 * 60 * 60_000);
    expect((await stored(k)).filter((each) => each.state === 'proposed')).toHaveLength(1);
  });

  it('remembers a rejection for 7 days from when it was rejected', async () => {
    const k = await kit();
    const now = Date.now();
    const day = 24 * 60 * 60_000;
    k.handlers[0].discover.mockResolvedValue([draft('config:p')]);
    const run = proposer(k);
    await run.tick(now - 6 * day);
    const [first] = await stored(k);
    await k.storage.transitionAction(first.id, ['proposed'], { state: 'rejected', endedAt: now });
    await run.tick(now + 2 * day);
    expect((await stored(k)).filter((each) => each.state === 'proposed')).toHaveLength(0);
  });

  it('does not propose a change again within 7 days of a revert of it', async () => {
    const k = await kit();
    const day = 24 * 60 * 60_000;
    const now = Date.now();
    k.handlers[0].replaces = (existing, next) =>
      existing.findingKey.startsWith('drift:p:') && next.findingKey.startsWith('drift:p:');
    k.handlers[0].discover.mockResolvedValue([draft('drift:p:a')]);
    const run = proposer(k);
    await run.tick(now - 2 * day);
    const [original] = await stored(k);
    await k.storage.transitionAction(original.id, ['proposed'], { state: 'approved' });
    await k.storage.transitionAction(original.id, ['approved'], { state: 'running', startedAt: 1 });
    await k.storage.transitionAction(original.id, ['running'], { state: 'succeeded' });
    const { newAction } = await import('../actions.service');
    const revert = await k.storage.createActionIfNoneOpen(
      newAction(
        'seed',
        'config_set',
        draft(`revert:${original.id}`),
        'approve',
        now - day,
        original.id,
      ),
    );
    await k.storage.transitionAction(revert!.id, ['proposed'], { state: 'approved' });
    await k.storage.transitionAction(revert!.id, ['approved'], { state: 'running', startedAt: 2 });
    await k.storage.transitionAction(revert!.id, ['running'], {
      state: 'succeeded',
      endedAt: now - day,
    });
    await k.storage.transitionAction(original.id, ['succeeded'], {
      state: 'succeeded',
      revertedBy: revert!.id,
    });

    // The same change, and a newer version of it that would replace it.
    for (const key of ['drift:p:a', 'drift:p:b']) {
      k.handlers[0].discover.mockResolvedValue([draft(key)]);
      await run.tick(now);
      expect((await stored(k)).filter((each) => each.state === 'proposed')).toEqual([]);
    }
    await run.tick(now + 6 * day + 60_000);
    expect(
      (await stored(k)).filter((each) => each.state === 'proposed').map((each) => each.findingKey),
    ).toEqual(['drift:p:b']);
  });

  it('finds a recent revert past the first page of successful actions', async () => {
    const day = 24 * 60 * 60_000;
    const k = await kit();
    const run = proposer(k);
    const now = Date.now();
    const list = k.storage.listActions.bind(k.storage);
    // The first page of successful actions holds none of the reverts; the second is the
    // real listing.
    const spy = jest.spyOn(k.storage, 'listActions').mockImplementation(async (id, params) => {
      if (params.states?.[0] !== 'succeeded') return list(id, params);
      if (!params.cursor) return { items: [], nextCursor: 'more' };
      return list(id, { ...params, cursor: undefined });
    });
    const original = await k.storage.createActionIfNoneOpen(
      newAction('seed', 'config_set', draft('drift:p:a'), 'approve', now - 2 * day),
    );
    const revert = await k.storage.createActionIfNoneOpen(
      newAction(
        'seed',
        'config_set',
        draft(`revert:${original!.id}`),
        'approve',
        now - day,
        original!.id,
      ),
    );
    for (const [id, endedAt] of [
      [original!.id, now - 2 * day],
      [revert!.id, now - day],
    ] as const) {
      await k.storage.transitionAction(id, ['proposed'], { state: 'approved' });
      await k.storage.transitionAction(id, ['approved'], { state: 'running', startedAt: 2 });
      await k.storage.transitionAction(id, ['running'], { state: 'succeeded', endedAt });
    }
    k.handlers[0].discover.mockResolvedValue([draft('drift:p:a')]);
    const warn = jest.spyOn((run as unknown as { logger: Logger }).logger, 'warn');
    await run.tick(now);
    expect(warn).not.toHaveBeenCalled();
    expect((await stored(k)).filter((each) => each.state === 'proposed')).toEqual([]);
    expect(spy).toHaveBeenCalledWith('seed', expect.objectContaining({ cursor: 'more' }));
    // Seven days after the revert ended it is proposed again.
    await run.tick(now + 6 * day + 60_000);
    expect(
      (await stored(k)).filter((each) => each.state === 'proposed').map((each) => each.findingKey),
    ).toEqual(['drift:p:a']);
  });

  it('does not read the rejection history when nothing was found', async () => {
    const k = await kit();
    const spy = jest.spyOn(k.storage, 'listActions');
    await proposer(k).tick(Date.now());
    expect(spy).not.toHaveBeenCalledWith('seed', expect.objectContaining({ states: ['rejected'] }));
    expect(spy).not.toHaveBeenCalledWith(
      'seed',
      expect.objectContaining({ states: ['succeeded'] }),
    );
  });

  it('asks the kind whether a rejection covers a draft when it says', async () => {
    const k = await kit();
    k.handlers[0].rejectionCovers = (rejected, next) =>
      rejected.findingKey === 'drift:p:a' && next.findingKey === 'drift:p:c';
    k.handlers[0].discover.mockResolvedValue([draft('drift:p:a')]);
    const run = proposer(k);
    const now = Date.now();
    await run.tick(now);
    const [first] = await stored(k);
    await k.storage.transitionAction(first.id, ['proposed'], { state: 'rejected' });
    k.handlers[0].discover.mockResolvedValue([draft('drift:p:a'), draft('drift:p:c')]);
    await run.tick(now + 1_000);
    expect(
      (await stored(k)).filter((each) => each.state === 'proposed').map((each) => each.findingKey),
    ).toEqual(['drift:p:a']);
  });

  it('leaves a rejection that switched the finding off to the ignore, so removing it brings the finding back', async () => {
    const k = await kit();
    k.handlers[0].replaces = (existing, next) =>
      existing.findingKey.startsWith('drift:p:') && next.findingKey.startsWith('drift:p:');
    k.handlers[0].discover.mockResolvedValue([draft('drift:p:a')]);
    const run = proposer(k);
    const now = Date.now();
    await run.tick(now);
    const [first] = await stored(k);
    await k.storage.transitionAction(first.id, ['proposed'], {
      state: 'rejected',
      message: ACTION_IGNORED_MESSAGE,
    });
    k.handlers[0].discover.mockResolvedValue([draft('drift:p:b')]);
    await run.tick(now + 1_000);
    expect(
      (await stored(k)).filter((each) => each.state === 'proposed').map((each) => each.findingKey),
    ).toEqual(['drift:p:b']);
  });

  it('keeps ticking when listing the connections throws', async () => {
    const k = await kit();
    const run = new ActionProposerService(k.storage, k.service, {
      list: () => {
        throw new Error('registry is changing');
      },
    });
    await expect(run.tick()).resolves.toBeUndefined();
  });

  it('expires an open proposal that a newer draft replaces, then proposes the new one', async () => {
    const k = await kit();
    k.handlers[0].replaces = (existing, next) =>
      existing.findingKey.startsWith('stuck:n1') && next.findingKey.startsWith('stuck:n1');
    k.handlers[0].discover.mockResolvedValue([draft('stuck:n1:a')]);
    const run = proposer(k);
    await run.tick(1_000);
    k.handlers[0].discover.mockResolvedValue([draft('stuck:n1:a,b')]);
    await run.tick(2_000);
    const actions = await stored(k);
    expect(actions.find((each) => each.findingKey === 'stuck:n1:a')).toMatchObject({
      state: 'expired',
      message: 'A newer proposal for the same problem replaces this one.',
    });
    expect(actions.find((each) => each.findingKey === 'stuck:n1:a,b')?.state).toBe('proposed');
  });

  it('does not propose a newer version of a recently rejected proposal', async () => {
    const k = await kit();
    k.handlers[0].replaces = (existing, next) =>
      existing.findingKey.startsWith('stuck:n1') && next.findingKey.startsWith('stuck:n1');
    k.handlers[0].discover.mockResolvedValue([draft('stuck:n1:a')]);
    const run = proposer(k);
    const now = Date.now();
    await run.tick(now);
    const [first] = await stored(k);
    await k.storage.transitionAction(first.id, ['proposed'], { state: 'rejected' });
    k.handlers[0].discover.mockResolvedValue([draft('stuck:n1:a,b')]);
    await run.tick(now + 1_000);
    expect((await stored(k)).filter((each) => each.state === 'proposed')).toEqual([]);
  });

  it('still proposes an unrelated problem after a rejection the kind does not count as replaced', async () => {
    const k = await kit();
    k.handlers[0].replaces = (existing, next) =>
      existing.findingKey === 'stuck:n1:a' && next.findingKey.includes(':a');
    k.handlers[0].discover.mockResolvedValue([draft('stuck:n1:a')]);
    const run = proposer(k);
    const now = Date.now();
    await run.tick(now);
    const [first] = await stored(k);
    await k.storage.transitionAction(first.id, ['proposed'], { state: 'rejected' });
    k.handlers[0].discover.mockResolvedValue([draft('stuck:n1:z')]);
    await run.tick(now + 1_000);
    expect(
      (await stored(k)).filter((each) => each.state === 'proposed').map((each) => each.findingKey),
    ).toEqual(['stuck:n1:z']);
  });

  it('keeps a pending revert when the finding is not among the drafts', async () => {
    const k = await kit();
    const revert = await k.storage.createActionIfNoneOpen({
      ...(await import('../actions.service')).newAction(
        'seed',
        'config_set',
        draft('revert:act:0'),
        'approve',
        1_000,
        'act:0',
      ),
    });
    await proposer(k).tick(2_000);
    expect((await k.storage.getAction(revert!.id))?.state).toBe('proposed');
  });

  it('skips a kind in Observe', async () => {
    const k = await kit();
    await k.storage.saveActionMode('seed', 'config_set', 'observe', 1);
    k.handlers[0].discover.mockResolvedValue([draft('config:p')]);
    await proposer(k).tick();
    expect(k.handlers[0].discover).not.toHaveBeenCalled();
    expect(await stored(k)).toEqual([]);
  });

  it('skips everything without the licence feature', async () => {
    const k = await kit();
    k.license.hasFeature.mockReturnValue(false);
    k.handlers[0].discover.mockResolvedValue([draft('config:p')]);
    await proposer(k).tick();
    expect(k.handlers[0].discover).not.toHaveBeenCalled();
  });

  it('looks only at live seed connections, and one failing kind does not stop the others', async () => {
    const k = await kit();
    k.cluster.seedOf.mockImplementation((id: string) => (id === 'member' ? 'seed' : id));
    k.handlers[0].support.mockRejectedValueOnce(new Error('boom'));
    k.handlers[0].discover.mockResolvedValue([draft('config:p')]);
    await proposer(k, [
      { id: 'member', isConnected: true },
      { id: 'down', isConnected: false },
      { id: 'seed', isConnected: true },
      { id: 'other', isConnected: true },
    ]).tick();
    expect(k.handlers[0].discover.mock.calls.map(([id]) => id)).toEqual(['other']);
  });
});
