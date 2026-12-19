import { useState } from 'react';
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
  const [copied, setCopied] = useState(false);
  const diff = diffOf(payload, value);
  const where = `${payload.namespace}/${payload.name}`;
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
    await navigator.clipboard?.writeText(diff);
    setCopied(true);
  };
  return (
    <div className="space-y-2 text-sm" data-testid="operator-config">
      <p className="font-medium" data-testid="operator-config-applies">
        {APPLIES_LABEL[payload.applies]}
      </p>
      <p>
        Patches spec.extraConfig of Valkey {where}. The value reaches every node, not only the
        drifted {payload.drift.length === 1 ? 'one' : 'ones'}: {payload.nodes.length} nodes (
        {payload.nodes.map((node) => node.address).join(', ')}).
      </p>
      {payload.candidates.length > 1 && (
        <fieldset className="space-y-1" disabled={disabled || !onValue}>
          <legend className="text-sm">The drifted nodes differ. Value to set:</legend>
          {payload.candidates.map((candidate) => (
            <label key={candidate.value} className="flex items-center gap-2">
              <input
                type="radio"
                name="operator-value"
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
          {copied ? 'Copied' : 'Copy diff'}
        </Button>
      )}
      {payload.reconciledBy && (
        <div className="rounded border border-amber-500/50 p-2 space-y-1">
          <p>
            {payload.reconciledBy} manages this resource and may put a direct patch back. Copy the
            diff into its source instead.
          </p>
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
