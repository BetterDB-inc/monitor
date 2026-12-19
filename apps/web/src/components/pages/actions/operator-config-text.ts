import type { ActionView, OperatorConfigPayload } from '@betterdb/shared';

export const APPLIES_LABEL: Record<OperatorConfigPayload['applies'], string> = {
  live: 'Applies live: no pod restarts.',
  restart: 'Restarts pods: the operator rolls every pod to apply it.',
  may_restart:
    'May restart pods: BetterDB does not know this operator release, so it cannot tell whether the change applies live.',
};

export function operatorPayloadOf(
  action: Pick<ActionView, 'kind' | 'payload'>,
): OperatorConfigPayload | null {
  return action.kind === 'operator_config' ? (action.payload as OperatorConfigPayload) : null;
}

export function diffOf(payload: OperatorConfigPayload, value: string | null): string | null {
  return payload.candidates.find((each) => each.value === value)?.diff ?? null;
}

// What the proposal's PATCH command holds until an admin picks one of the candidates.
export const PICKED_AT_APPROVAL = '<value picked at approval>';

// A value as a config line spells it: quoted when empty or when it holds a space.
export function configArg(value: string): string {
  return value === '' || /\s/.test(value) ? `"${value}"` : value;
}

// The commands with the picked value in place of the placeholder, once there is one.
export function commandsWithValue<T extends { command: string }>(
  commands: T[],
  value: string | null | undefined,
): T[] {
  if (value == null) return commands;
  return commands.map((each) =>
    each.command.includes(PICKED_AT_APPROVAL)
      ? { ...each, command: each.command.replace(PICKED_AT_APPROVAL, configArg(value)) }
      : each,
  );
}
