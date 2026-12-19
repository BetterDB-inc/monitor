import { useId, useState } from 'react';
import type { OperatorConfigPayload } from '@betterdb/shared';
import { Button } from '@/components/ui/button';
import { APPLIES_LABEL, diffOf } from './operator-config-text';

interface OperatorConfigDetailsProps {
  payload: OperatorConfigPayload;
  value: string | null;
  onValue?: (value: string) => void;
  patchAnyway?: boolean;
  onPatchAnyway?: (on: boolean) => void;
  disabled?: boolean;
}

// What an operator_config action changes: the diff of the resource and the nodes it reaches,
// or the one node it sets back.
export function OperatorConfigDetails({
  payload,
  value,
  onValue,
  patchAnyway,
  onPatchAnyway,
  disabled,
}: OperatorConfigDetailsProps) {
  // The diff last copied, and whether it reached the clipboard; another value starts over.
  const [copied, setCopied] = useState<{ diff: string; ok: boolean } | null>(null);
  const radioName = useId();
  const diff = diffOf(payload, value);
  const where = `${payload.namespace}/${payload.name}`;
  // A rollback sets back BetterDB's own patch; it answers no drift of its own.
  const rollback = payload.rollbackFrom !== undefined;
  if (payload.mode === 'revert_node') {
    return (
      <div className="space-y-1 text-sm" data-testid="operator-config">
        <p>
          Only {payload.drift[0]?.pod} ({payload.nodes[0]?.address}) changes. The Valkey resource{' '}
          {where} is left as it is.
        </p>
      </div>
    );
  }
  const copy = async () => {
    if (!diff) return;
    try {
      if (!navigator.clipboard) throw new Error('no clipboard');
      await navigator.clipboard.writeText(diff);
      setCopied({ diff, ok: true });
    } catch {
      setCopied({ diff, ok: false });
    }
  };
  const copyState = copied && copied.diff === diff ? copied : null;
  return (
    <div className="space-y-2 text-sm" data-testid="operator-config">
      <p className="font-medium" data-testid="operator-config-applies">
        {APPLIES_LABEL[payload.applies]}
      </p>
      <p>
        Patches spec.extraConfig of Valkey {where}.{' '}
        {rollback
          ? 'Sets it back on every node'
          : `The value reaches every node, not only the drifted ${payload.drift.length === 1 ? 'one' : 'ones'}`}
        : {payload.nodes.length} nodes ({payload.nodes.map((node) => node.address).join(', ')}).
      </p>
      {payload.candidates.length > 1 && (
        <fieldset className="space-y-1" disabled={disabled || !onValue}>
          <legend className="text-sm">The drifted nodes differ. Value to set:</legend>
          {payload.candidates.map((candidate) => (
            <label key={candidate.value} className="flex items-center gap-2">
              <input
                type="radio"
                name={radioName}
                value={candidate.value}
                checked={value === candidate.value}
                onChange={() => onValue?.(candidate.value)}
              />
              <code>
                {payload.directive} {candidate.value}
              </code>{' '}
              (on{' '}
              {payload.drift
                .filter((each) => each.live === candidate.value)
                .map((each) => each.pod)
                .join(', ')}
              )
            </label>
          ))}
        </fieldset>
      )}
      {diff ? (
        <pre
          className="text-xs font-mono bg-muted rounded p-2 overflow-x-auto"
          data-testid="operator-config-diff"
        >
          {diff}
        </pre>
      ) : (
        <p className="text-muted-foreground">Pick a value to see the change.</p>
      )}
      {diff && (
        <Button variant="outline" size="sm" onClick={copy}>
          {copyState?.ok ? 'Copied' : 'Copy diff'}
        </Button>
      )}
      {copyState && !copyState.ok && (
        <p className="text-destructive" role="alert">
          Could not copy to the clipboard. Copy it from the box above.
        </p>
      )}
      {payload.reconciledBy && (
        <div className="rounded border border-amber-500/50 p-2 space-y-1">
          {rollback ? (
            <p>{payload.reconciledBy} manages this resource and may put the patch back.</p>
          ) : (
            <p>
              {payload.reconciledBy} manages this resource and may put a direct patch back. Copy the
              diff into its source instead. If {payload.reconciledBy} puts the resource back and
              removes the line BetterDB added, the operator restarts every pod.
            </p>
          )}
          {onPatchAnyway && (
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={patchAnyway ?? false}
                onChange={(event) => onPatchAnyway(event.target.checked)}
                disabled={disabled}
              />
              Patch the resource anyway
            </label>
          )}
        </div>
      )}
    </div>
  );
}
