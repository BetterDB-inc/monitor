import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  DEFAULT_PLACEMENT_SETTINGS,
  type PlacementPolicySaved,
  type PlacementSettings,
} from '@betterdb/shared';

const { canMutate } = vi.hoisted(() => ({ canMutate: vi.fn(() => true) }));
vi.mock('../../hooks/useCanMutate', () => ({ useCanMutate: canMutate }));

import { ApiError } from '../../api/client';
import { PlacementPolicyDrawer } from './PlacementPolicyDrawer';
import { formOf, settingsOf } from './placement-policy-form';

const stored: PlacementSettings = {
  ...DEFAULT_PLACEMENT_SETTINGS,
  triggerRatio: 3,
  maxCpuShare: 0.4,
  maintenanceWindows: [{ days: [1, 3], start: '02:00', durationMinutes: 120 }],
  excludedShardIds: ['node-a'],
  excludedSlots: [100, 101, 102, 5000],
};

function open(
  save = vi.fn(),
  onOpenChange = vi.fn(),
  autoOn = false,
  settings: PlacementSettings = stored,
  nodes: ReadonlyArray<{ id: string; master: string }> | null = null,
) {
  render(
    <PlacementPolicyDrawer
      open
      onOpenChange={onOpenChange}
      settings={settings}
      version={4}
      autoOn={autoOn}
      onSave={save}
      nodes={nodes}
    />,
  );
  return { save, onOpenChange };
}

const saved = (policyVersion: number, exclusionsExpandProblem: string | null = null) =>
  ({
    policyVersion,
    exclusionsExpanded: exclusionsExpandProblem === null,
    exclusionsExpandProblem,
  }) as unknown as PlacementPolicySaved;

const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement;

describe('PlacementPolicyDrawer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    canMutate.mockReturnValue(true);
  });

  it('shows every field with its saved value', () => {
    open();
    expect(field('Trigger ratio').value).toBe('3');
    expect(field('Resolve ratio').value).toBe('1.25');
    expect(field('CPU share limit').value).toBe('0.4');
    expect(field('Network share limit').value).toBe('');
    expect(field('Node CPU limit (µs/s)').value).toBe('800000');
    expect(field('Sustain (minutes)').value).toBe('30');
    expect(field('Slot cooldown (days)').value).toBe('7');
    expect(field('No return (days)').value).toBe('7');
    expect(field('Moves per hour').value).toBe('4');
    expect(field('GiB moved per hour').value).toBe('2');
    expect(field('Maintenance windows').value).toBe('Mon,Wed 02:00 120');
    expect(field('Excluded shards').value).toBe('node-a');
    expect(field('Excluded slots').value).toBe('100-102, 5000');
    expect(field('Abort latency (ms)').value).toBe('50');
    expect(field('Verify (minutes)').value).toBe('10');
    expect(field('Verify tolerance').value).toBe('0.5');
    expect(screen.getByRole('switch', { name: 'Roll back worse moves' })).toBeChecked();
  });

  it('names the trigger settings apart from the settings that shape moves', () => {
    open();
    const description = screen.getByRole('dialog', { name: 'Placement policy' });
    expect(description).toHaveTextContent(
      'The trigger ratio, sustain minutes and CPU share limit decide when the sustained trigger fires; the trigger shows on the card and does not move slots yet. The resolve ratio, the node CPU limit and the exclusions shape suggested slot moves now.',
    );
    expect(screen.getByText(/before the trigger fires/)).not.toHaveTextContent('Not applied yet');
    expect(screen.getByText(/also counts as over the trigger/)).not.toHaveTextContent(
      'Not applied yet',
    );
    expect(description).toHaveTextContent(
      'The safety checks read the moves per hour, the GiB moved per hour, the abort latency and the maintenance windows.',
    );
    for (const hint of [/go over this in an hour/, /PING slower/, /only 0 holds/, /every window/]) {
      expect(screen.getByText(hint)).not.toHaveTextContent('Not applied yet');
    }
  });

  it('says that a verify window over 59 minutes is capped', () => {
    open();
    expect(screen.getByText(/to judge it/)).toHaveTextContent(
      'How long node CPU is measured after a move settles, to judge it. A window over 59 minutes is capped at 59: the monitor keeps an hour of node CPU, less the minute a move settles.',
    );
    expect(screen.getByText(/counts as ineffective/)).not.toHaveTextContent('Not applied yet');
  });

  it('saves the edited policy at the version it was opened with and closes', async () => {
    const { save, onOpenChange } = open(vi.fn().mockResolvedValue(saved(5)));
    fireEvent.change(field('Trigger ratio'), { target: { value: '2.5' } });
    fireEvent.change(field('Excluded slots'), { target: { value: '7-8' } });
    fireEvent.click(screen.getByRole('switch', { name: 'Roll back worse moves' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        { ...stored, triggerRatio: 2.5, excludedSlots: [7, 8], autoRollback: false },
        4,
      ),
    );
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it('stays open and says the shard nodes were not added when the cluster did not answer', async () => {
    const save = vi
      .fn()
      .mockResolvedValueOnce(saved(5, 'CLUSTER NODES did not answer within 2 s'))
      .mockResolvedValueOnce(saved(6));
    const { onOpenChange } = open(save);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByRole('status')).toHaveTextContent(
      "Saved, but the shard's other nodes were not added: CLUSTER NODES did not answer within 2 s.",
    );
    expect(onOpenChange).not.toHaveBeenCalledWith(false);

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(save).toHaveBeenLastCalledWith(stored, 5);
  });

  it('shows the errors the server gives and stays open', async () => {
    const save = vi.fn().mockRejectedValue(
      new ApiError('Invalid placement policy', 400, {
        message: 'Invalid placement policy',
        errors: ['resolveRatio: must be under triggerRatio'],
      }),
    );
    const { onOpenChange } = open(save);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'resolveRatio: must be under triggerRatio',
    );
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it('says the policy changed when the saved version moved on', async () => {
    open(
      vi
        .fn()
        .mockRejectedValue(
          new ApiError('stale', 409, { message: 'stale', reason: 'version_conflict' }),
        ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Someone saved the policy after you opened it',
    );
  });

  it('leaves a drawer opened again alone when an earlier save finishes', async () => {
    let finish: (value: PlacementPolicySaved) => void = () => undefined;
    const save = vi.fn(() => new Promise<PlacementPolicySaved>((done) => (finish = done)));
    const onOpenChange = vi.fn();
    const drawer = (open: boolean) => (
      <PlacementPolicyDrawer
        open={open}
        onOpenChange={onOpenChange}
        settings={stored}
        version={4}
        onSave={save}
      />
    );
    const { rerender } = render(drawer(true));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    rerender(drawer(false));
    rerender(drawer(true));

    finish(saved(5));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    await new Promise((done) => setTimeout(done, 0));

    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('refuses a window longer than a day before asking the server', async () => {
    const { save } = open();
    fireEvent.change(field('Maintenance windows'), { target: { value: 'Mon 02:00 1440000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Maintenance window 1: minutes must be from 1 to 1440',
    );
    expect(save).not.toHaveBeenCalled();
  });

  it('refuses a line it cannot read before asking the server', async () => {
    const { save } = open();
    fireEvent.change(field('Maintenance windows'), { target: { value: 'Mon 02:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Maintenance window 1');
    expect(save).not.toHaveBeenCalled();
  });

  it('marks the fields that have errors and points them at the error', async () => {
    const { save } = open();
    fireEvent.change(field('Trigger ratio'), { target: { value: '' } });
    fireEvent.change(field('Excluded slots'), { target: { value: '99999' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await screen.findByRole('alert');
    for (const name of ['Trigger ratio', 'Excluded slots']) {
      expect(field(name)).toHaveAttribute('aria-invalid', 'true');
      const described = field(name).getAttribute('aria-describedby') ?? '';
      expect(
        described
          .split(' ')
          .map((id) => document.getElementById(id)?.textContent ?? '')
          .join(' '),
      ).toMatch(name === 'Trigger ratio' ? /triggerRatio/ : /Excluded slots/);
    }
    expect(field('Resolve ratio')).not.toHaveAttribute('aria-invalid');
    expect(save).not.toHaveBeenCalled();
  });

  it('marks the field the server refuses', async () => {
    open(
      vi.fn().mockRejectedValue(
        new ApiError('Invalid placement policy', 400, {
          message: 'Invalid placement policy',
          errors: ['resolveRatio: must be below triggerRatio'],
        }),
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await screen.findByRole('alert');
    expect(field('Resolve ratio')).toHaveAttribute('aria-invalid', 'true');
    expect(field('Trigger ratio')).not.toHaveAttribute('aria-invalid');
  });

  it('shows the policy read-only to a member', () => {
    canMutate.mockReturnValue(false);
    open();
    expect(field('Trigger ratio')).toBeDisabled();
    expect(screen.getByRole('switch', { name: 'Roll back worse moves' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    expect(screen.getByText('Only an admin can change the policy.')).toBeInTheDocument();
  });
});

describe('placement policy form', () => {
  it('reads back the settings it shows', () => {
    expect(settingsOf(formOf(stored))).toEqual({ ok: true, settings: stored });
    expect(settingsOf(formOf(DEFAULT_PLACEMENT_SETTINGS))).toEqual({
      ok: true,
      settings: DEFAULT_PLACEMENT_SETTINGS,
    });
  });

  it('reads spaces around a range dash and drops repeated slots', () => {
    const form = formOf(stored);
    const result = settingsOf({ ...form, excludedSlots: '100 - 102, 101, 5000 5000' });
    expect(result).toEqual({
      ok: true,
      settings: { ...stored, excludedSlots: [100, 101, 102, 5000] },
    });
  });

  it('refuses a slot past 16383 and a field that is not a number', () => {
    const form = formOf(stored);
    const result = settingsOf({
      ...form,
      numbers: { ...form.numbers, sustainMinutes: 'soon' },
      excludedSlots: '16380-16384',
    });
    expect(result).toEqual({
      ok: false,
      errors: [expect.stringContaining('sustainMinutes'), expect.stringContaining('16380-16384')],
    });
  });
});

describe('PlacementPolicyDrawer in Auto', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    canMutate.mockReturnValue(true);
  });

  it('warns that saving drops Auto to Approve, naming the loosened fields', () => {
    open(vi.fn(), vi.fn(), true);
    expect(screen.queryByText(/drops Auto to Approve/)).not.toBeInTheDocument();

    fireEvent.change(field('Moves per hour'), { target: { value: '6' } });
    fireEvent.change(field('Trigger ratio'), { target: { value: '2.5' } });
    fireEvent.change(field('Excluded slots'), { target: { value: '100-102, 5000, 6000' } });

    expect(screen.getByRole('status')).toHaveTextContent(
      'Saving drops Auto to Approve, because it loosens: Trigger ratio, Moves per hour.',
    );
  });

  it('compares the excluded shards as the server does, with the other nodes of each shard', () => {
    const shard = { ...stored, excludedShardIds: ['node-a', 'node-a-r'] };
    const nodes = [
      { id: 'node-a', master: '-' },
      { id: 'node-a-r', master: 'node-a' },
      { id: 'node-b', master: '-' },
    ];
    open(vi.fn(), vi.fn(), true, shard, nodes);

    fireEvent.change(field('Excluded shards'), { target: { value: 'node-a-r' } });
    expect(screen.queryByText(/drops Auto to Approve/)).not.toBeInTheDocument();

    fireEvent.change(field('Excluded shards'), { target: { value: 'node-b' } });
    expect(screen.getByRole('status')).toHaveTextContent(
      'Saving drops Auto to Approve, because it loosens: Excluded shards.',
    );
  });

  it('holds the excluded shards as pending, not as a drop, while the shard nodes are unknown', () => {
    const shard = { ...stored, excludedShardIds: ['node-a', 'node-a-r'] };
    open(vi.fn(), vi.fn(), true, shard, null);

    fireEvent.change(field('Excluded shards'), { target: { value: 'node-a-r' } });
    expect(screen.queryByText(/drops Auto to Approve/)).not.toBeInTheDocument();
    expect(
      screen.getByText('Whether the excluded shards loosen the policy is checked once the cluster nodes are read.'),
    ).toBeInTheDocument();

    fireEvent.change(field('Moves per hour'), { target: { value: '6' } });
    expect(screen.getByText(/drops Auto to Approve/)).toHaveTextContent(
      'Saving drops Auto to Approve, because it loosens: Moves per hour.',
    );
  });

  it('gives no warning outside Auto', () => {
    open();
    fireEvent.change(field('Moves per hour'), { target: { value: '6' } });
    expect(screen.queryByText(/drops Auto to Approve/)).not.toBeInTheDocument();
  });
});
