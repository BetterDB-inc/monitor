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
