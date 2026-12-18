import {
  ACTION_REVERT_WINDOW_MS,
  defaultPlacementSettings,
  type Action,
  type PlacementAction,
} from '@betterdb/shared';
import { PlacementModeError } from '../../placement/placement.service';
import { newAction } from '../actions.service';
import {
  adminRequest,
  draft,
  fakeHandler,
  kit,
  placementStatus,
  type Kit,
} from './action-test-kit';

async function propose(k: Kit, findingKey = 'config:p', overrides: Partial<Action> = {}) {
  const action = {
    ...newAction('seed', 'config_set', draft(findingKey), 'approve', Date.now()),
    createdAt: 1_000,
    ...overrides,
  };
  const stored = await k.storage.createActionIfNoneOpen(action);
  if (!stored) throw new Error('not stored');
  return stored;
}

async function finished(k: Kit, state: 'succeeded' | 'failed' = 'succeeded', endedAt = Date.now()) {
  const action = await propose(k);
  await k.storage.transitionAction(action.id, ['proposed'], { state: 'approved' });
  await k.storage.transitionAction(action.id, ['approved'], { state: 'running', startedAt: 1 });
  return (await k.storage.transitionAction(action.id, ['running'], {
    state,
    endedAt,
    result: {
      verified: state === 'succeeded',
      warnings: [],
      nodes: [
        {
          nodeId: 'n1',
          address: '10.0.0.1:6379',
          status: 'done',
          message: null,
          before: 'no',
          after: 'yes',
          at: 1,
        },
      ],
    },
  })) as Action;
}

describe('ActionsService', () => {
  describe('modes', () => {
    it('defaults a native kind to Recommend and lists kinds in order', async () => {
      const k = await kit([fakeHandler('migration_cancel'), fakeHandler('config_set')]);
      const kinds = await k.service.kinds('seed');
      expect(kinds.map((each) => each.kind)).toEqual([
        'slot_move',
        'migration_cancel',
        'config_set',
      ]);
      expect(kinds[1]).toMatchObject({
        mode: 'recommend',
        effectiveMode: 'recommend',
        backedBy: 'actions',
        selectableModes: ['observe', 'recommend', 'approve'],
        settingsLink: null,
        connectionName: 'prod',
        connectionAddress: '10.0.0.1:6379',
      });
    });

    it('reads and writes slot_move through placement', async () => {
      const k = await kit();
      k.placement.getStatus.mockResolvedValue(
        placementStatus({ mode: 'approve', effectiveMode: 'approve' }),
      );
      const [slotMove] = await k.service.kinds('seed');
      expect(slotMove).toMatchObject({
        kind: 'slot_move',
        backedBy: 'placement',
        mode: 'approve',
        settingsLink: '/cluster',
        support: { maxMode: 'approve' },
      });
      await k.service.setMode('seed', 'slot_move', 'observe', adminRequest());
      expect(k.placement.setMode).toHaveBeenCalledWith('seed', 'observe');
      expect(await k.storage.getActionModes('seed')).toEqual([]);
    });

    it('maps a placement refusal to a mode refusal', async () => {
      const k = await kit();
      k.placement.setMode.mockRejectedValueOnce(
        new PlacementModeError('Needs durable storage', 'memory_storage'),
      );
      expect(await k.service.setMode('seed', 'slot_move', 'approve', adminRequest())).toEqual({
        status: 'mode_unavailable',
        blockedBy: 'memory_storage',
        detail: 'Needs durable storage',
      });
    });

    it('refuses Auto on a kind whose ceiling is Approve and a mode above what support allows', async () => {
      const k = await kit();
      expect(await k.service.setMode('seed', 'config_set', 'auto', adminRequest())).toEqual({
        status: 'mode_unavailable',
        blockedBy: 'mode_ceiling',
        detail: 'This kind of action never runs on Auto.',
      });
      k.handlers[0].support.mockResolvedValue({
        issues: [{ reason: 'flag_off', detail: 'Set the flag.' }],
        maxMode: 'recommend',
      });
      expect(await k.service.setMode('seed', 'config_set', 'approve', adminRequest())).toEqual({
        status: 'mode_unavailable',
        blockedBy: 'flag_off',
        detail: 'Set the flag.',
      });
      expect(await k.storage.getActionModes('seed')).toEqual([]);
    });

    it('lets a mode be lowered while support caps the kind below it', async () => {
      const k = await kit();
      await k.service.setMode('seed', 'config_set', 'approve', adminRequest());
      k.handlers[0].support.mockResolvedValue({
        issues: [{ reason: 'not_connected', detail: 'Not connected.' }],
        maxMode: 'observe',
      });
      const [, kind] = await k.service.kinds('seed');
      expect(kind.selectableModes).toEqual(['observe', 'recommend', 'approve']);
      expect(
        await k.service.setMode('seed', 'config_set', 'recommend', adminRequest()),
      ).toMatchObject({ mode: 'recommend', effectiveMode: 'observe' });
      expect(
        await k.service.setMode('seed', 'config_set', 'approve', adminRequest()),
      ).toMatchObject({ status: 'mode_unavailable', blockedBy: 'not_connected' });
    });

    it('ends an approved action that has not run when the kind is set to Observe, but keeps reverts', async () => {
      const k = await kit();
      const request = adminRequest();
      await k.service.setMode('seed', 'config_set', 'approve', request);
      const waiting = await propose(k, 'config:a');
      await k.storage.transitionAction(waiting.id, ['proposed'], {
        state: 'approved',
        approvedAt: 1,
      });
      const revert = await propose(k, 'revert:act:0', { revertOf: 'act:0' });
      const approvedRevert = await propose(k, 'revert:act:1', { revertOf: 'act:1' });
      await k.storage.transitionAction(approvedRevert.id, ['proposed'], {
        state: 'approved',
        approvedAt: 1,
      });
      await k.service.setMode('seed', 'config_set', 'observe', request);
      expect(await k.storage.getAction(waiting.id)).toMatchObject({
        state: 'expired',
        message: 'The mode was set to Observe.',
      });
      expect((await k.storage.getAction(revert.id))?.state).toBe('proposed');
      expect((await k.storage.getAction(approvedRevert.id))?.state).toBe('approved');
    });

    it('stores a mode, records it, and expires proposals when set to Observe', async () => {
      const k = await kit();
      const request = adminRequest();
      const proposed = await propose(k);
      expect(await k.service.setMode('seed', 'config_set', 'approve', request)).toMatchObject({
        mode: 'approve',
        effectiveMode: 'approve',
      });
      expect((await k.storage.getAction(proposed.id))?.state).toBe('proposed');
      await k.service.setMode('seed', 'config_set', 'observe', request);
      expect(await k.storage.getAction(proposed.id)).toMatchObject({
        state: 'expired',
        message: 'The mode was set to Observe.',
      });
      expect(k.activity.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'action.mode',
          targetType: 'action_kind',
          targetId: 'config_set',
          statusCode: 200,
        }),
      );
      expect(request.recorded).toHaveBeenCalled();
    });

    it('leaves approved actions alone when the mode is lowered to Recommend', async () => {
      const k = await kit();
      await k.service.setMode('seed', 'config_set', 'approve', adminRequest());
      const action = await propose(k);
      await k.storage.transitionAction(action.id, ['proposed'], { state: 'approved' });
      await k.service.setMode('seed', 'config_set', 'recommend', adminRequest());
      expect((await k.storage.getAction(action.id))?.state).toBe('approved');
    });
  });

  describe('approve', () => {
    it('approves a proposal that passes the gate, folding in the options', async () => {
      const handler = fakeHandler('config_set', {
        withApproval: (action, options) =>
          ({ ...(action.payload as object), persist: options.persist }) as Action['payload'],
      });
      const k = await kit([handler]);
      await k.storage.saveActionMode('seed', 'config_set', 'approve', 1);
      const action = await propose(k);
      const result = await k.service.approve('seed', action.id, { persist: true }, adminRequest());
      expect(result).toMatchObject({
        status: 'approved',
        action: {
          state: 'approved',
          approvedBy: { source: 'ui', userId: 'u1', email: 'admin@example.com' },
          payload: { persist: true },
        },
      });
      expect(result.status === 'approved' && result.action.gateDecisions).toHaveLength(1);
      expect(k.activity.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'action.approve', statusCode: 200, targetId: action.id }),
      );
    });

    it('answers not found for a missing action or one on another connection', async () => {
      const k = await kit();
      const action = await propose(k);
      expect(await k.service.approve('other', action.id, {}, adminRequest())).toEqual({
        status: 'not_found',
      });
      expect(await k.service.approve('seed', 'act:missing', {}, adminRequest())).toEqual({
        status: 'not_found',
      });
      expect(k.activity.record).toHaveBeenLastCalledWith(
        expect.objectContaining({ statusCode: 404 }),
      );
    });

    it('expires a proposal past its expiry instead of approving it', async () => {
      const k = await kit();
      await k.storage.saveActionMode('seed', 'config_set', 'approve', 1);
      const action = await propose(k, 'config:p', { expiresAt: Date.now() - 1 });
      expect(await k.service.approve('seed', action.id, {}, adminRequest())).toEqual({
        status: 'stale',
        message: 'Nobody decided in time.',
      });
      expect((await k.storage.getAction(action.id))?.state).toBe('expired');
    });

    it('refuses an action that is not proposed', async () => {
      const k = await kit();
      const action = await propose(k);
      await k.storage.transitionAction(action.id, ['proposed'], { state: 'rejected' });
      expect(await k.service.approve('seed', action.id, {}, adminRequest())).toEqual({
        status: 'not_proposed',
        state: 'rejected',
      });
    });

    it('refuses in Recommend mode, keeps it proposed and appends the gate', async () => {
      const k = await kit();
      const action = await propose(k);
      const result = await k.service.approve('seed', action.id, {}, adminRequest());
      expect(result).toMatchObject({ status: 'blocked', blockedBy: 'mode' });
      const stored = await k.storage.getAction(action.id);
      expect(stored?.state).toBe('proposed');
      expect(stored?.gateDecisions).toHaveLength(1);
      expect(k.activity.record).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
    });

    it('refuses with the blockers when a node is locked', async () => {
      const k = await kit();
      await k.storage.saveActionMode('seed', 'config_set', 'approve', 1);
      const other = await propose(k, 'other', { nodeIds: ['n2'] });
      await k.storage.transitionAction(other.id, ['proposed'], { state: 'approved' });
      await k.storage.transitionAction(other.id, ['approved'], { state: 'running', startedAt: 1 });
      const action = await propose(k);
      const result = await k.service.approve('seed', action.id, {}, adminRequest());
      expect(result).toMatchObject({
        status: 'blocked',
        blockedBy: 'node_locked',
        blockers: [expect.objectContaining({ kind: 'node_locked', nodeId: 'n2' })],
      });
    });

    it('expires a proposal whose finding is gone', async () => {
      const k = await kit();
      await k.storage.saveActionMode('seed', 'config_set', 'approve', 1);
      k.handlers[0].validate.mockResolvedValue([{ kind: 'stale', detail: 'The hazard is gone.' }]);
      const action = await propose(k);
      expect(await k.service.approve('seed', action.id, {}, adminRequest())).toEqual({
        status: 'stale',
        message: 'The hazard is gone.',
      });
      expect(await k.storage.getAction(action.id)).toMatchObject({
        state: 'expired',
        message: 'The hazard is gone.',
      });
    });

    it('applies the sign-in rule per kind', async () => {
      const k = await kit([fakeHandler('config_set'), fakeHandler('migration_cancel')]);
      k.support.signIn.mockReturnValue(false);
      await k.storage.saveActionMode('seed', 'config_set', 'approve', 1);
      await k.storage.saveActionMode('seed', 'migration_cancel', 'approve', 1);
      const config = await propose(k);
      expect(await k.service.approve('seed', config.id, {}, adminRequest())).toMatchObject({
        status: 'blocked',
        blockedBy: 'no_sign_in',
      });
      const cancel = await k.storage.createActionIfNoneOpen(
        newAction(
          'seed',
          'migration_cancel',
          {
            ...draft('stuck:n1:j'),
            payload: { sourceNodeId: 'n1', sourceAddress: 'a', jobNames: ['j'], slotRanges: [] },
          },
          'approve',
          Date.now(),
        ),
      );
      expect((await k.service.approve('seed', cancel!.id, {}, adminRequest())).status).toBe(
        'approved',
      );
      k.support.anonymousApproveAllowed.mockReturnValue(false);
      const again = await k.storage.createActionIfNoneOpen(
        newAction(
          'seed',
          'migration_cancel',
          {
            ...draft('stuck:n9:j'),
            payload: { sourceNodeId: 'n9', sourceAddress: 'a', jobNames: ['j'], slotRanges: [] },
          },
          'approve',
          Date.now(),
        ),
      );
      expect((await k.service.approve('seed', again!.id, {}, adminRequest())).status).toBe(
        'blocked',
      );
    });
  });

  describe('reject', () => {
    it('cancels an approved action before it runs, and not one that is running', async () => {
      const k = await kit();
      const action = await propose(k);
      await k.storage.transitionAction(action.id, ['proposed'], {
        state: 'approved',
        approvedAt: 1,
      });
      expect(
        await k.service.reject('seed', action.id, 'changed my mind', adminRequest()),
      ).toMatchObject({
        status: 'rejected',
        action: {
          state: 'rejected',
          message: 'Cancelled before it ran.',
          rejectedReason: 'changed my mind',
        },
      });
      const running = await propose(k, 'config:b');
      await k.storage.transitionAction(running.id, ['proposed'], {
        state: 'approved',
        approvedAt: 1,
      });
      await k.storage.transitionAction(running.id, ['approved'], {
        state: 'running',
        startedAt: 1,
      });
      expect(await k.service.reject('seed', running.id, undefined, adminRequest())).toEqual({
        status: 'not_proposed',
        state: 'running',
      });
    });

    it('shares one gate read between views of the same open action', async () => {
      const k = await kit();
      const action = await propose(k);
      await k.service.view('seed', action.id);
      await k.service.view('seed', action.id);
      expect(k.handlers[0].validate).toHaveBeenCalledTimes(1);
      await k.storage.transitionAction(action.id, ['proposed'], {
        state: 'approved',
        approvedAt: 1,
      });
      await k.service.view('seed', action.id);
      expect(k.handlers[0].validate).toHaveBeenCalledTimes(2);
    });

    it('rejects with a trimmed reason, and refuses one that is not proposed', async () => {
      const k = await kit();
      const action = await propose(k);
      const result = await k.service.reject(
        'seed',
        action.id,
        `  ${'x'.repeat(600)}  `,
        adminRequest(),
      );
      expect(result).toMatchObject({
        status: 'rejected',
        action: { state: 'rejected', message: 'Rejected.' },
      });
      expect(result.status === 'rejected' && result.action.rejectedReason).toHaveLength(500);
      expect(await k.service.reject('seed', action.id, undefined, adminRequest())).toEqual({
        status: 'not_proposed',
        state: 'rejected',
      });
      expect(k.activity.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'action.reject', statusCode: 409 }),
      );
    });
  });

  describe('ignores', () => {
    const ignorable = () =>
      fakeHandler('config_set', {
        ignoreKeyOf: (action: Action) => (action.revertOf === null ? 'p' : null),
        ignoreLabelOf: (key: string) => `${key} (old-p)`,
      });

    it('rejects and stops proposing for good when asked, and records both', async () => {
      const k = await kit([ignorable()]);
      const action = await propose(k);
      const result = await k.service.reject('seed', action.id, undefined, adminRequest(), {
        ignore: true,
      });
      expect(result).toMatchObject({
        status: 'rejected',
        action: { state: 'rejected', message: 'Rejected, and not proposed again on this cluster.' },
      });
      expect(await k.storage.listActionIgnores('seed')).toEqual([
        {
          connectionId: 'seed',
          kind: 'config_set',
          key: 'p',
          createdAt: expect.any(Number),
          createdBy: 'u1',
        },
      ]);
      expect(k.activity.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'action.ignore.add',
          statusCode: 200,
          targetType: 'action_ignore',
          targetId: 'config_set:p',
        }),
      );
      expect(await k.service.ignores('seed')).toEqual([
        expect.objectContaining({ key: 'p', label: 'p (old-p)' }),
      ]);
    });

    it('refuses to stop proposing a kind that does not offer it, and leaves the proposal open', async () => {
      const k = await kit();
      const action = await propose(k);
      expect(
        await k.service.reject('seed', action.id, undefined, adminRequest(), { ignore: true }),
      ).toEqual({
        status: 'not_ignorable',
        message: 'This kind of action cannot be switched off.',
      });
      expect((await k.storage.getAction(action.id))?.state).toBe('proposed');
      expect(await k.storage.listActionIgnores('seed')).toEqual([]);
    });

    it('leaves the proposal open when the ignore cannot be stored, so asking again finishes both', async () => {
      const k = await kit([ignorable()]);
      const action = await propose(k);
      const add = jest
        .spyOn(k.storage, 'addActionIgnore')
        .mockRejectedValueOnce(new Error('disk full'));
      await expect(
        k.service.reject('seed', action.id, undefined, adminRequest(), { ignore: true }),
      ).rejects.toThrow('disk full');
      expect((await k.storage.getAction(action.id))?.state).toBe('proposed');
      add.mockRestore();
      expect(
        await k.service.reject('seed', action.id, undefined, adminRequest(), { ignore: true }),
      ).toMatchObject({ status: 'rejected' });
      expect((await k.storage.listActionIgnores('seed')).map((each) => each.key)).toEqual(['p']);
    });

    it('takes the ignore back when the action could not be rejected, but keeps one made before', async () => {
      const k = await kit([ignorable()]);
      const action = await propose(k);
      await k.storage.transitionAction(action.id, ['proposed'], { state: 'approved' });
      await k.storage.transitionAction(action.id, ['approved'], { state: 'running' });
      expect(
        await k.service.reject('seed', action.id, undefined, adminRequest(), { ignore: true }),
      ).toMatchObject({ status: 'not_proposed', state: 'running' });
      expect(await k.storage.listActionIgnores('seed')).toEqual([]);
      expect(k.activity.record).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: 'action.ignore.add' }),
      );
      await k.service.ignore('seed', action.id, adminRequest());
      await k.service.reject('seed', action.id, undefined, adminRequest(), { ignore: true });
      expect((await k.storage.listActionIgnores('seed')).map((each) => each.key)).toEqual(['p']);
    });

    it('keeps the ignore and answers success when the action closed meanwhile, as when it expired because of it', async () => {
      const k = await kit([ignorable()]);
      const action = await propose(k);
      await k.storage.transitionAction(action.id, ['proposed'], { state: 'expired' });
      expect(
        await k.service.reject('seed', action.id, undefined, adminRequest(), { ignore: true }),
      ).toMatchObject({ status: 'rejected', action: { state: 'expired' } });
      expect((await k.storage.listActionIgnores('seed')).map((each) => each.key)).toEqual(['p']);
      expect(k.activity.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'action.ignore.add' }),
      );
    });

    it('does not take back an ignore another request stored', async () => {
      const k = await kit([ignorable()]);
      const action = await propose(k);
      await k.storage.transitionAction(action.id, ['proposed'], { state: 'approved' });
      await k.storage.transitionAction(action.id, ['approved'], { state: 'running' });
      // Stored by another request just before this one.
      await k.storage.addActionIgnore({
        connectionId: 'seed',
        kind: 'config_set',
        key: 'p',
        createdAt: 1,
        createdBy: 'u2',
      });
      expect(
        await k.service.reject('seed', action.id, undefined, adminRequest(), { ignore: true }),
      ).toMatchObject({ status: 'not_proposed', state: 'running' });
      expect((await k.storage.listActionIgnores('seed')).map((each) => each.key)).toEqual(['p']);
    });

    it('writes nothing for a plain rejection', async () => {
      const k = await kit([ignorable()]);
      const action = await propose(k);
      await k.service.reject('seed', action.id, undefined, adminRequest());
      expect(await k.storage.listActionIgnores('seed')).toEqual([]);
    });

    it('stops proposing what a finished action fixed, such as one that was reverted', async () => {
      const k = await kit([ignorable()]);
      const action = await finished(k);
      expect(await k.service.ignore('seed', action.id, adminRequest())).toMatchObject({
        status: 'ignored',
        ignore: { key: 'p', label: 'p (old-p)' },
      });
      expect(await k.service.ignore('seed', 'act:missing', adminRequest())).toEqual({
        status: 'not_found',
      });
    });

    it('answers with the stored ignore and records nothing when it was already switched off', async () => {
      const k = await kit([ignorable()]);
      const action = await finished(k);
      await k.storage.addActionIgnore({
        connectionId: 'seed',
        kind: 'config_set',
        key: 'p',
        createdAt: 1,
        createdBy: 'u2',
      });
      const request = adminRequest();
      expect(await k.service.ignore('seed', action.id, request)).toMatchObject({
        status: 'ignored',
        ignore: { key: 'p', createdAt: 1, createdBy: 'u2' },
      });
      expect(k.activity.record).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: 'action.ignore.add' }),
      );
      // Keeps the route from recording it in the service's place.
      expect(request.recorded).toHaveBeenCalled();
    });

    it('records no ignore on a reject when the parameter was already switched off', async () => {
      const k = await kit([ignorable()]);
      const action = await propose(k);
      await k.storage.addActionIgnore({
        connectionId: 'seed',
        kind: 'config_set',
        key: 'p',
        createdAt: 1,
        createdBy: 'u2',
      });
      expect(
        await k.service.reject('seed', action.id, undefined, adminRequest(), { ignore: true }),
      ).toMatchObject({ status: 'rejected', action: { state: 'rejected' } });
      expect(k.activity.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'action.reject' }),
      );
      expect(k.activity.record).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: 'action.ignore.add' }),
      );
    });

    it('removes an ignore and records it, and says when there was none', async () => {
      const k = await kit([ignorable()]);
      const action = await propose(k);
      await k.service.reject('seed', action.id, undefined, adminRequest(), { ignore: true });
      expect(await k.service.removeIgnore('seed', 'config_set', 'p', adminRequest())).toBe(true);
      expect(await k.storage.listActionIgnores('seed')).toEqual([]);
      expect(await k.service.removeIgnore('seed', 'config_set', 'p', adminRequest())).toBe(false);
      expect(k.activity.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'action.ignore.remove', statusCode: 404 }),
      );
    });

    it('shows on a view what stopping would switch off', async () => {
      const k = await kit([ignorable()]);
      const action = await propose(k);
      expect(await k.service.view('seed', action.id)).toMatchObject({
        ignoreKey: 'p',
        ignoreLabel: 'p (old-p)',
      });
      const plain = await kit();
      const other = await propose(plain);
      expect(await plain.service.view('seed', other.id)).toMatchObject({
        ignoreKey: null,
        ignoreLabel: null,
      });
    });
  });

  describe('revert', () => {
    function revertible(k: Kit) {
      k.handlers[0].revert.mockImplementation((action: Action) =>
        draft(`revert:${action.id}`, { nodeIds: ['n1'] }),
      );
    }

    async function ended(k: Kit, id: string, state: 'succeeded' | 'failed', status = 'done') {
      await k.storage.transitionAction(id, ['approved'], { state: 'running', startedAt: 1 });
      const action = (await k.storage.transitionAction(id, ['running'], {
        state,
        result: {
          verified: state === 'succeeded',
          warnings: [],
          nodes: [
            {
              nodeId: 'n1',
              address: '10.0.0.1:6379',
              status: status as 'done',
              message: null,
              before: 'yes',
              after: 'no',
              at: 1,
            },
          ],
        },
      })) as Action;
      await k.service.revertEnded(action);
    }

    it('creates and approves a revert, and marks the original once the revert ran', async () => {
      const k = await kit();
      revertible(k);
      await k.storage.saveActionMode('seed', 'config_set', 'approve', 1);
      const original = await finished(k);
      const result = await k.service.revert('seed', original.id, adminRequest());
      expect(result).toMatchObject({
        status: 'reverting',
        revert: { state: 'approved', revertOf: original.id },
        original: { id: original.id },
      });
      const revertId = result.status === 'reverting' ? result.revert.id : '';
      expect((await k.storage.getAction(original.id))?.revertedBy).toBeNull();
      await ended(k, revertId, 'succeeded');
      expect((await k.storage.getAction(original.id))?.revertedBy).toBe(revertId);
      expect(k.activity.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'action.revert', statusCode: 200 }),
      );
    });

    it('links a finished revert whose link was never written instead of reverting twice', async () => {
      const k = await kit();
      revertible(k);
      await k.storage.saveActionMode('seed', 'config_set', 'approve', 1);
      const original = await finished(k);
      const first = await k.service.revert('seed', original.id, adminRequest());
      const revertId = first.status === 'reverting' ? first.revert.id : '';
      await k.storage.transitionAction(revertId, ['approved'], { state: 'running', startedAt: 1 });
      await k.storage.transitionAction(revertId, ['running'], { state: 'succeeded' });
      expect((await k.storage.getAction(original.id))?.revertedBy).toBeNull();

      expect(await k.service.revert('seed', original.id, adminRequest())).toEqual({
        status: 'cannot_revert',
        why: 'This action was already reverted.',
      });
      expect((await k.storage.getAction(original.id))?.revertedBy).toBe(revertId);
      const open = await k.storage.listActions('seed', { states: ['proposed', 'approved'] });
      expect(open.items).toEqual([]);
    });

    it('leaves the original revertible when its revert sent nothing', async () => {
      const k = await kit();
      revertible(k);
      await k.storage.saveActionMode('seed', 'config_set', 'approve', 1);
      const original = await finished(k);
      const result = await k.service.revert('seed', original.id, adminRequest());
      const revertId = result.status === 'reverting' ? result.revert.id : '';
      await ended(k, revertId, 'failed', 'not_sent');
      const reread = (await k.storage.getAction(original.id)) as Action;
      expect(reread.revertedBy).toBeNull();
      expect(k.service.viewOf(reread, null).revertible).toBe(true);
    });

    it.each(['failed', 'skipped'])(
      'leaves the original revertible when the revert node was %s',
      async (status) => {
        const k = await kit();
        revertible(k);
        await k.storage.saveActionMode('seed', 'config_set', 'approve', 1);
        const original = await finished(k);
        const result = await k.service.revert('seed', original.id, adminRequest());
        const revertId = result.status === 'reverting' ? result.revert.id : '';
        await ended(k, revertId, 'failed', status);
        expect((await k.storage.getAction(original.id))?.revertedBy).toBeNull();
      },
    );

    it('leaves the original revertible after a revert that failed part way', async () => {
      const k = await kit();
      revertible(k);
      await k.storage.saveActionMode('seed', 'config_set', 'approve', 1);
      const original = await finished(k);
      const result = await k.service.revert('seed', original.id, adminRequest());
      const revertId = result.status === 'reverting' ? result.revert.id : '';
      await ended(k, revertId, 'failed', 'done');
      const reread = (await k.storage.getAction(original.id)) as Action;
      expect(reread.revertedBy).toBeNull();
      expect(k.service.viewOf(reread, null).revertible).toBe(true);
    });

    it('gives a revert proposal no more time than the revert window', async () => {
      const k = await kit();
      revertible(k);
      const endedAt = Date.now() - 23 * 60 * 60_000;
      const original = await finished(k, 'succeeded', endedAt);
      const healthy = await k.cluster.readPlacementNodeFacts();
      k.cluster.readPlacementNodeFacts.mockResolvedValue({
        nodes: [{ id: 'n1', state: 'failed' }],
        clusterStateOk: true,
      });
      const result = await k.service.revert('seed', original.id, adminRequest());
      expect(result.status).toBe('blocked');
      const revert = result.status === 'blocked' ? result.revert! : null;
      expect(revert?.expiresAt).toBe(endedAt + ACTION_REVERT_WINDOW_MS);
      k.cluster.readPlacementNodeFacts.mockResolvedValue(healthy);
      (k.storage as unknown as { actions: Map<string, Action> }).actions.set(revert!.id, {
        ...revert!,
        expiresAt: Date.now() - 1,
      });
      expect(await k.service.approve('seed', revert!.id, {}, adminRequest())).toEqual({
        status: 'stale',
        message: 'Nobody decided in time.',
      });
    });

    it('does not mark the original while its revert waits', async () => {
      const k = await kit();
      revertible(k);
      const healthy = await k.cluster.readPlacementNodeFacts();
      k.cluster.readPlacementNodeFacts.mockResolvedValue({
        nodes: [{ id: 'n1', state: 'failed' }],
        clusterStateOk: true,
      });
      const original = await finished(k);
      const blocked = await k.service.revert('seed', original.id, adminRequest());
      expect(blocked.status).toBe('blocked');
      expect((await k.storage.getAction(original.id))?.revertedBy).toBeNull();
      expect(await k.service.revert('seed', original.id, adminRequest())).toEqual({
        status: 'cannot_revert',
        why: 'A revert of this action is already open.',
      });
      const revertId = blocked.status === 'blocked' ? blocked.revert!.id : '';
      await k.service.reject('seed', revertId, undefined, adminRequest());
      const reread = (await k.storage.getAction(original.id)) as Action;
      expect(k.service.viewOf(reread, null).revertible).toBe(true);

      k.cluster.readPlacementNodeFacts.mockResolvedValue(healthy);
      const second = await k.service.revert('seed', original.id, adminRequest());
      expect(second.status).toBe('reverting');
      expect((await k.storage.getAction(original.id))?.revertedBy).toBeNull();
    });

    it('leaves the revert proposed and says why when the gate refuses it', async () => {
      const k = await kit();
      revertible(k);
      k.cluster.readPlacementNodeFacts.mockResolvedValue({
        nodes: [{ id: 'n1', state: 'failed' }],
        clusterStateOk: true,
      });
      const original = await finished(k);
      const result = await k.service.revert('seed', original.id, adminRequest());
      expect(result).toMatchObject({
        status: 'blocked',
        blockedBy: 'unhealthy_node',
        revert: { state: 'proposed' },
      });
    });

    it.each(['recommend', 'observe'] as const)(
      'reverts while the kind is in %s, since a revert undoes a change that already ran',
      async (mode) => {
        const k = await kit();
        revertible(k);
        const original = await finished(k);
        await k.storage.saveActionMode('seed', 'config_set', mode, 1);
        const result = await k.service.revert('seed', original.id, adminRequest());
        expect(result).toMatchObject({ status: 'reverting', revert: { state: 'approved' } });
      },
    );

    it('still refuses a revert when support blocks the kind, such as the install flag being off', async () => {
      const k = await kit();
      revertible(k);
      const original = await finished(k);
      k.handlers[0].support.mockResolvedValue({
        issues: [{ reason: 'flag_off', detail: 'Set the flag.' }],
        maxMode: 'recommend',
      });
      const result = await k.service.revert('seed', original.id, adminRequest());
      expect(result).toMatchObject({ status: 'blocked', blockedBy: 'unsupported' });
    });

    it.each<[string, (k: Kit) => Promise<Action>, string]>([
      ['still open', (k) => propose(k), 'Only a finished action can be reverted.'],
      [
        'past the window',
        (k) => finished(k, 'succeeded', Date.now() - ACTION_REVERT_WINDOW_MS - 1),
        'The revert window of 24 hours has passed.',
      ],
      [
        'already reverted',
        async (k) => {
          const action = await finished(k);
          return (await k.storage.transitionAction(action.id, ['succeeded'], {
            state: 'succeeded',
            revertedBy: 'act:x',
          })) as Action;
        },
        'This action was already reverted.',
      ],
      [
        'a revert itself',
        async (k) => {
          const action = await finished(k);
          await k.storage.transitionAction(action.id, ['succeeded'], { state: 'succeeded' });
          const stored = (await k.storage.getAction(action.id)) as Action;
          (k.storage as unknown as { actions: Map<string, Action> }).actions.set(action.id, {
            ...stored,
            revertOf: 'act:0',
          });
          return { ...stored, revertOf: 'act:0' };
        },
        'A revert cannot itself be reverted.',
      ],
    ])('refuses to revert an action %s', async (_name, make, why) => {
      const k = await kit();
      revertible(k);
      const action = await make(k);
      expect(await k.service.revert('seed', action.id, adminRequest())).toEqual({
        status: 'cannot_revert',
        why,
      });
    });

    it('refuses a kind that cannot be undone', async () => {
      const k = await kit();
      const action = await finished(k);
      expect(await k.service.revert('seed', action.id, adminRequest())).toEqual({
        status: 'cannot_revert',
        why: 'This kind of action cannot be undone.',
      });
    });

    it('marks revertible views', async () => {
      const k = await kit();
      revertible(k);
      const action = await finished(k, 'failed');
      expect(k.service.viewOf(action, null).revertible).toBe(true);
      expect(k.service.viewOf({ ...action, revertedBy: 'act:x' }, null).revertible).toBe(false);
    });
  });

  describe('inbox', () => {
    function placementAction(
      id: string,
      createdAt: number,
      overrides: Partial<PlacementAction> = {},
    ): PlacementAction {
      return {
        id,
        connectionId: 'seed',
        clusterNodes: ['p1'],
        kind: 'spread',
        state: 'proposed',
        modeAtCreation: 'approve',
        plan: null,
        settingsSnapshot: defaultPlacementSettings(),
        policyVersion: 1,
        gateDecisions: [],
        approvedBy: null,
        proposedBy: 'm',
        loadBefore: null,
        loadProjected: null,
        loadMeasured: null,
        verdict: null,
        sourceShardId: 'abcdef1234567890',
        rollbackOf: null,
        rolledBackBy: null,
        createdAt,
        approvedAt: null,
        startedAt: null,
        endedAt: null,
        verifiedAt: null,
        anomalyEventIds: [],
        message: 'Shard is hot.',
        ...overrides,
      };
    }

    async function seeded() {
      const k = await kit();
      await propose(k, 'a', { createdAt: 300 });
      const closed = await propose(k, 'b', { createdAt: 100 });
      await k.storage.transitionAction(closed.id, ['proposed'], { state: 'rejected' });
      await k.storage.createPlacementAction(placementAction('11111111-p', 200), []);
      await k.storage.createPlacementAction(
        placementAction('22222222-p', 50, { state: 'expired', endedAt: 60 }),
        [],
      );
      await k.storage.createPlacementAction(
        placementAction('33333333-r', 10, { kind: 'rollback' }),
        [],
      );
      await k.storage.createCacheProposal({
        id: 'cp1',
        connection_id: 'seed',
        cache_name: 'faq',
        cache_type: 'semantic_cache',
        proposal_type: 'threshold_adjust',
        proposal_payload: { category: null, current_threshold: 0.1, new_threshold: 0.2 },
        reasoning: 'Hit rate is low.',
        proposed_at: 250,
        expires_at: 10_000_000_000_000,
      });
      return k;
    }

    it('merges open items oldest first, with the open count', async () => {
      const k = await seeded();
      const page = await k.service.inbox('seed', { open: true, limit: 50 });
      expect(page.items.map((item) => [item.source, item.kind])).toEqual([
        ['placement', 'slot_move'],
        ['cache_proposal', 'cache_threshold_adjust'],
        ['action', 'config_set'],
      ]);
      expect(page.openCount).toBe(3);
      expect(page.items[0]).toMatchObject({
        title: 'Move slots off shard abcdef12',
        reason: 'Shard is hot.',
        decidable: false,
        link: '/cluster',
      });
      expect(page.items[1]).toMatchObject({
        kindLabel: 'Cache threshold',
        link: '/cache-proposals',
        reason: 'Hit rate is low.',
      });
      expect(page.items[2]).toMatchObject({
        decidable: true,
        action: { revertible: false, gate: null },
      });
      expect(page.items[2].link).toBe(`/actions?id=${encodeURIComponent(page.items[2].sourceId)}`);
    });

    it('lists closed items newest first and filters by kind', async () => {
      const k = await seeded();
      const page = await k.service.inbox('seed', { open: false, limit: 50 });
      expect(page.items.map((item) => [item.source, item.state])).toEqual([
        ['action', 'rejected'],
        ['placement', 'expired'],
      ]);
      expect(page.openCount).toBe(3);
      const slotMoves = await k.service.inbox('seed', {
        open: true,
        kinds: ['slot_move'],
        limit: 50,
      });
      expect(slotMoves.items.map((item) => item.kind)).toEqual(['slot_move']);
      expect(slotMoves.openCount).toBe(3);
    });

    it('pages with a cursor', async () => {
      const k = await seeded();
      const first = await k.service.inbox('seed', { open: true, limit: 2 });
      expect(first.items).toHaveLength(2);
      const second = await k.service.inbox('seed', {
        open: true,
        limit: 2,
        cursor: first.nextCursor!,
      });
      expect(second.items.map((item) => item.source)).toEqual(['action']);
      expect(second.nextCursor).toBeNull();
    });

    it('lists an open scaling recommendation as a read-only item, and leaves out a snoozed one', async () => {
      const k = await seeded();
      const record = {
        id: 'rec-1',
        clusterId: 'seed',
        direction: 'out' as const,
        status: 'open' as const,
        openedAt: 400,
        updatedAt: 400,
        lastRecommendedAt: 400,
        quietMs: 0,
        quietCountedAt: null,
        revision: 0,
        highestTarget: 5,
        highestShards: 3,
        closedAt: null,
        currentShards: 3,
        targetShards: 5,
        uncappedTarget: 5,
        rules: ['cpu' as const, 'memory' as const],
        evidence: {} as never,
        targetHistory: [],
        snooze: null,
        actedOn: null,
        clearedReason: null,
        clearedBlockers: null,
      };
      await k.storage.createScaleRecommendation(record);
      const page = await k.service.inbox('seed', { open: true, kinds: ['scale_out'], limit: 50 });
      expect(page.items).toEqual([
        expect.objectContaining({
          source: 'scale_recommendation',
          sourceId: 'rec-1',
          kindLabel: 'Scaling recommendation',
          title: 'Add 2 shards (3 to 5)',
          reason: expect.stringContaining('Recommended on CPU and memory.'),
          decidable: false,
          link: '/cluster?connection=seed',
          action: null,
        }),
      ]);
      expect(page.openCount).toBe(4);
      await k.storage.updateScaleRecommendation({
        ...record,
        snooze: { at: 500, until: Date.now() + 60_000, note: null, target: 5, by: null },
      });
      const snoozed = await k.service.inbox('seed', { open: true, kinds: ['scale_out'], limit: 50 });
      expect(snoozed.items).toEqual([]);
    });

    it('lists an open scale-in recommendation under its own kind', async () => {
      const k = await seeded();
      await k.storage.createScaleRecommendation({
        id: 'rec-in',
        clusterId: 'seed',
        direction: 'in',
        status: 'open',
        openedAt: 400,
        updatedAt: 400,
        lastRecommendedAt: 400,
        quietMs: 0,
        quietCountedAt: null,
        revision: 0,
        highestTarget: 4,
        highestShards: 5,
        closedAt: null,
        currentShards: 5,
        targetShards: 4,
        uncappedTarget: 4,
        rules: ['cpu', 'memory'],
        evidence: {} as never,
        targetHistory: [],
        snooze: null,
        actedOn: null,
        clearedReason: null,
        clearedBlockers: null,
      });
      const page = await k.service.inbox('seed', { open: true, kinds: ['scale_in'], limit: 50 });
      expect(page.items).toEqual([
        expect.objectContaining({
          source: 'scale_recommendation',
          sourceId: 'rec-in',
          kind: 'scale_in',
          title: 'Remove 1 shard (5 to 4)',
          reason: expect.stringContaining('CPU and memory stayed low on each of the last 14 days.'),
          decidable: false,
          action: null,
        }),
      ]);
    });

    it('leaves out sources the licence does not cover', async () => {
      const k = await seeded();
      k.license.hasFeature.mockReturnValue(false);
      const page = await k.service.inbox('seed', { open: true, limit: 50 });
      expect(page.items.map((item) => item.source)).toEqual(['action']);
    });
  });
});
