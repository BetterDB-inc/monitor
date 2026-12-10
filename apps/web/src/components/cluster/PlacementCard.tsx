import {
  PLACEMENT_MODES,
  type PlacementBalance,
  type PlacementMode,
  type PlacementBlocker,
  type PlacementPolicyInvalid,
  type PlacementSettings,
  type PlacementStatus,
  type PlacementSupportReason,
} from '@betterdb/shared';
import { useState, type ComponentProps } from 'react';
import { useCanMutate } from '../../hooks/useCanMutate';
import { usePlacement, usePlacementNodes } from '../../hooks/usePlacement';
import { RebalanceSuggestion } from '../anomalies/RebalanceSuggestion';
import { REBALANCE_BLOCKED, clockTime, formatRatio } from '../anomalies/anomaly-display';
import type { RebalanceExecutionBlocker } from '../../types/anomaly';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '../ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Input } from '../ui/input';
import { PlacementActions, autoRules } from './PlacementActions';
import { PlacementPolicyDrawer } from './PlacementPolicyDrawer';

const MODE_LABELS: Record<PlacementMode, string> = {
  observe: 'Observe',
  recommend: 'Recommend',
  approve: 'Approve',
  auto: 'Auto',
};

const MODE_HINTS: Record<PlacementMode, string> = {
  observe: 'Shows load and imbalance, and why a shard cannot be fixed by moving slots.',
  recommend: 'Shows a plan with the projected load. A plan runs only when an admin starts it.',
  approve: 'Runs a proposed move after an admin approves it.',
  auto: 'Runs moves without approval when every policy rule allows it.',
};

function highestSupported(status: PlacementStatus): PlacementMode {
  return (
    [...PLACEMENT_MODES].reverse().find((mode) => status.support.modes[mode].available) ?? 'observe'
  );
}

function ModeSelector({
  status,
  saving,
  onSelect,
}: {
  status: PlacementStatus;
  saving: boolean;
  onSelect: (mode: PlacementMode) => void;
}) {
  const canMutate = useCanMutate();
  return (
    <div className="space-y-1">
      <div role="group" aria-label="Placement mode" className="flex flex-wrap gap-2">
        {PLACEMENT_MODES.map((mode) => {
          const current = status.mode === mode;
          const selectable = status.selectableModes.includes(mode);
          return (
            <Button
              key={mode}
              size="sm"
              variant={current ? 'default' : 'outline'}
              aria-pressed={current}
              title={MODE_HINTS[mode]}
              disabled={!canMutate || saving || (!current && !selectable)}
              onClick={() => {
                if (!current) onSelect(mode);
              }}
            >
              {MODE_LABELS[mode]}
            </Button>
          );
        })}
      </div>
      <p className="text-muted-foreground">{MODE_HINTS[status.mode]}</p>
      <AutoState status={status} />
    </div>
  );
}

function AutoState({ status }: { status: PlacementStatus }) {
  const optIn = status.autoOptIn;
  if (status.mode === 'auto' && optIn) {
    return (
      <p className="text-muted-foreground">
        {`Auto turned on by ${optIn.email ?? 'an admin'} at ${clockTime(optIn.at)}.`}
      </p>
    );
  }
  const drop = status.autoDrop;
  return (
    <>
      {status.mode !== 'auto' && drop && (
        <p className="text-yellow-600 dark:text-yellow-500">
          {`Auto dropped to Approve at ${clockTime(drop.at)}: ${drop.detail}`}
        </p>
      )}
      <AutoUnavailable status={status} />
    </>
  );
}

function AutoUnavailable({ status }: { status: PlacementStatus }) {
  const auto = status.support.modes.auto;
  if (auto.available) return null;
  const issue = status.support.issues.find((each) => each.reason === auto.blockedBy);
  if (!issue) return null;
  return <p className="text-muted-foreground">{`Auto is unavailable: ${issue.detail}`}</p>;
}

function AutoDialog({
  status,
  saving,
  onClose,
  onConfirm,
}: {
  status: PlacementStatus;
  saving: boolean;
  onClose: () => void;
  onConfirm: (confirmName: string) => void;
}) {
  const [typed, setTyped] = useState('');
  const label = `Type ${status.connectionName} to confirm`;
  return (
    <Dialog open onOpenChange={(next) => !saving && !next && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Turn on Auto</DialogTitle>
          <DialogDescription>
            Auto runs slot moves without approval when every rule below allows it.
          </DialogDescription>
        </DialogHeader>
        <ul aria-label="Auto rules" className="list-disc pl-5 text-sm text-muted-foreground">
          {autoRules(status.settings).map((rule) => (
            <li key={rule}>{rule}</li>
          ))}
        </ul>
        <label className="space-y-1 text-sm">
          <span>{label}</span>
          <Input
            aria-label={label}
            autoComplete="off"
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
          />
        </label>
        <DialogFooter>
          <Button variant="outline" disabled={saving} onClick={onClose}>
            Keep it off
          </Button>
          <Button
            disabled={saving || typed !== status.connectionName}
            onClick={() => onConfirm(typed)}
          >
            Turn on Auto
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function EffectiveMode({ status }: { status: PlacementStatus }) {
  if (status.effectiveMode === status.mode) return null;
  const blockedBy = status.support.modes[status.mode].blockedBy;
  const issue = status.support.issues.find((each) => each.reason === blockedBy);
  return (
    <p className="text-yellow-600 dark:text-yellow-500">
      {`${MODE_LABELS[status.mode]} is set, but this cluster runs as ${MODE_LABELS[status.effectiveMode]}`}
      {issue ? `: ${issue.detail}` : '.'}
      {status.mode === 'auto' && status.effectiveMode === 'approve'
        ? ' Until Auto can run, slot moves are proposed here and each one needs an approval.'
        : null}
    </p>
  );
}

const AUTO_ONLY: readonly PlacementSupportReason[] = ['tier', 'auto_flag_off'];

function Support({ status }: { status: PlacementStatus }) {
  const issues = status.support.issues.filter((issue) => !AUTO_ONLY.includes(issue.reason));
  if (issues.length === 0) return null;
  return (
    <ul aria-label="What limits placement" className="list-disc pl-5 text-muted-foreground">
      {issues.map((issue) => (
        <li key={issue.reason}>{issue.detail}</li>
      ))}
    </ul>
  );
}

const BAR_HEADROOM = 1.25;

function SustainLine({
  shard,
  auto,
}: {
  shard: PlacementBalance['shards'][number];
  auto: boolean;
}) {
  if (shard.sustainRatio === null) return null;
  const baseline =
    shard.baselineRatio === null ? '' : `, ${formatRatio(shard.baselineRatio)} over 6 hours`;
  const autoWarm =
    auto && shard.autoWarmUntil !== null
      ? `. Auto warming up until ${clockTime(shard.autoWarmUntil)}`
      : '';
  return (
    <p className="text-xs text-muted-foreground">
      {shard.trigger !== 'short_history'
        ? `Sustained ${formatRatio(shard.sustainRatio)} the median${baseline}${autoWarm}`
        : shard.warmUntil === null
          ? 'Warming up'
          : `Warming up until ${clockTime(shard.warmUntil)}`}
    </p>
  );
}

function triggerSentence(balance: PlacementBalance, settings: PlacementSettings): string {
  const share =
    settings.maxCpuShare === null
      ? ''
      : `, or above ${Math.round(settings.maxCpuShare * 100)}% of the cluster CPU,`;
  return `The trigger for slot moves fires only when the sustained load stays over ${formatRatio(balance.triggerRatio)}${share} for ${settings.sustainMinutes} minutes.`;
}

function BalanceBars({
  balance,
  settings,
  auto,
}: {
  balance: PlacementBalance | null;
  settings: PlacementSettings;
  auto: boolean;
}) {
  if (!balance) return <p className="text-muted-foreground">No per-slot load sampled yet.</p>;
  const scale = Math.max(
    balance.triggerRatio * BAR_HEADROOM,
    ...balance.shards.map((shard) => Math.max(shard.ratio ?? 0, shard.sustainRatio ?? 0)),
  );
  const at = (ratio: number) => `${Math.min(100, (ratio / scale) * 100)}%`;
  return (
    <div className="space-y-2">
      {balance.settling && (
        <p className="text-muted-foreground">
          Slots changed owner and the load is still being measured.
        </p>
      )}
      <ul aria-label="Load against the median" className="space-y-2">
        {balance.shards.map((shard) => (
          <li key={shard.shardId} className="space-y-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-mono">{shard.address}</span>
              <span className="flex items-center gap-2 text-muted-foreground">
                {shard.ratio === null ? 'No slots' : `${formatRatio(shard.ratio)} the median`}
                {shard.overTrigger && <Badge variant="destructive">Over the trigger</Badge>}
                {shard.trigger === 'over' && <Badge variant="destructive">Sustained</Badge>}
              </span>
            </div>
            <div className="relative h-2 rounded bg-muted" aria-hidden="true">
              <div
                className={`h-2 rounded ${shard.overTrigger ? 'bg-destructive' : 'bg-primary'}`}
                style={{ width: at(shard.ratio ?? 0) }}
              />
              <div
                className="absolute top-[-2px] h-3 w-px bg-foreground/60"
                style={{ left: at(balance.triggerRatio) }}
              />
            </div>
            {shard.sustainRatio !== null && (
              <div className="h-1 rounded bg-muted" aria-hidden="true">
                <div
                  className={`h-1 rounded ${shard.trigger === 'over' ? 'bg-destructive' : 'bg-primary/60'}`}
                  style={{ width: at(shard.sustainRatio) }}
                />
              </div>
            )}
            <SustainLine shard={shard} auto={auto} />
          </li>
        ))}
      </ul>
      <p className="text-muted-foreground">
        {`A shard over ${formatRatio(balance.triggerRatio)} the median load is a hot shard; a slot move aims to bring it under ${formatRatio(balance.resolveRatio)}. ${triggerSentence(balance, settings)}`}
      </p>
    </div>
  );
}

function PolicyInvalid({ invalid }: { invalid: PlacementPolicyInvalid | null }) {
  if (!invalid) return null;
  return (
    <div role="alert" className="space-y-1 rounded-md border border-destructive/50 p-3">
      <p className="font-medium text-destructive">The stored placement policy is invalid.</p>
      <p className="text-muted-foreground">
        {invalid.exclusionsReadable
          ? 'The fields below use their defaults until the policy is saved again; the exclusions are kept.'
          : 'The excluded shards and slots cannot be read, so no slot moves are suggested until the policy is saved again.'}
      </p>
      <ul className="list-disc pl-5 text-muted-foreground">
        {invalid.problems.map((problem) => (
          <li key={problem}>{problem}</li>
        ))}
      </ul>
    </div>
  );
}

function BlockerList({
  label,
  items,
  className,
}: {
  label: string;
  items: PlacementBlocker[];
  className: string;
}) {
  if (items.length === 0) return null;
  return (
    <ul aria-label={label} className={`list-disc pl-5 ${className}`}>
      {items.map((item) => (
        <li key={`${item.kind} ${item.scope} ${item.nodeId ?? ''} ${item.detail}`}>
          {item.detail}
        </li>
      ))}
    </ul>
  );
}

function Recommendations({ status, stale }: { status: PlacementStatus; stale: boolean }) {
  if (status.recommendations.length === 0) return null;
  const address = (shardId: string) =>
    status.balance?.shards.find((shard) => shard.shardId === shardId)?.address ?? shardId;
  return (
    <>
      {stale && (
        <p className="text-muted-foreground">
          The placement status could not be read again, so these checks may be out of date.
        </p>
      )}
      <ul aria-label="Suggested slot moves" className="space-y-2">
        {status.recommendations.map((recommendation) => {
          const { execution, gate } = recommendation;
          const autoHold =
            recommendation.autoHold && (gate.allowed || recommendation.autoHold.reason !== 'gate')
              ? recommendation.autoHold
              : null;
          const waitsFor = execution.available
            ? gate.blockers
            : gate.blockers.filter((blocker) => blocker.kind !== execution.blockedBy);
          return (
            <li key={recommendation.sourceShardId} className="space-y-1">
              <p>
                {`Move slots from ${address(recommendation.sourceShardId)} to ${recommendation.targetShardIds.map(address).join(', ')}.`}
              </p>
              {!execution.available && (
                <p className="text-muted-foreground">
                  {REBALANCE_BLOCKED[execution.blockedBy as RebalanceExecutionBlocker] ??
                    'Cannot run from this monitor.'}
                </p>
              )}
              {autoHold && (
                <p className="text-muted-foreground">{`Auto holds this plan: ${autoHold.detail}`}</p>
              )}
              {gate.allowed
                ? execution.available &&
                  !stale &&
                  !autoHold && <p className="text-muted-foreground">Would run now.</p>
                : waitsFor.length > 0 && (
                    <>
                      <p className="text-muted-foreground">Waits for:</p>
                      <BlockerList
                        label="Placement blockers"
                        items={waitsFor}
                        className="text-muted-foreground"
                      />
                    </>
                  )}
              <BlockerList
                label="Placement warnings"
                items={gate.warnings}
                className="text-yellow-600 dark:text-yellow-500"
              />
            </li>
          );
        })}
      </ul>
    </>
  );
}

function ShardAwarePolicyDrawer({
  connectionId,
  ...props
}: { connectionId: string } & Omit<ComponentProps<typeof PlacementPolicyDrawer>, 'nodes'>) {
  const { nodes } = usePlacementNodes(connectionId);
  const shardNodes =
    nodes?.map((node) => ({
      id: node.id,
      master: node.role === 'replica' ? (node.masterId ?? '-') : '-',
    })) ?? null;
  return <PlacementPolicyDrawer {...props} nodes={shardNodes} />;
}

export function PlacementCard({ connectionId }: { connectionId: string | undefined }) {
  return <ClusterPlacementCard key={connectionId ?? ''} connectionId={connectionId} />;
}

function ClusterPlacementCard({ connectionId }: { connectionId: string | undefined }) {
  const { licensed, status, error, setMode, saving, modeError, savePolicy } =
    usePlacement(connectionId);
  const canMutate = useCanMutate();
  const [policyOpen, setPolicyOpen] = useState(false);
  const [autoOpen, setAutoOpen] = useState(false);
  if (!licensed || !connectionId) return null;
  return (
    <>
      <Card role="region" aria-label="Slot placement">
        <CardHeader>
          <CardTitle className="flex flex-wrap items-center gap-2 text-lg">
            Slot placement
            {status && (
              <Badge variant="secondary">{`Supports up to ${MODE_LABELS[highestSupported(status)]}`}</Badge>
            )}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4 text-sm">
          {!status && !error && (
            <p className="text-muted-foreground">Reading the placement status…</p>
          )}
          {!status && error && (
            <p className="text-muted-foreground">Could not read the placement status.</p>
          )}
          {status && (
            <>
              <ModeSelector
                status={status}
                saving={saving}
                onSelect={(mode) => (mode === 'auto' ? setAutoOpen(true) : setMode(mode))}
              />
              {autoOpen && (
                <AutoDialog
                  status={status}
                  saving={saving}
                  onClose={() => setAutoOpen(false)}
                  onConfirm={(confirmName) => {
                    setMode('auto', confirmName);
                    setAutoOpen(false);
                  }}
                />
              )}
              {modeError && (
                <p role="alert" className="text-destructive">
                  {modeError.message}
                </p>
              )}
              <PolicyInvalid invalid={status.policyInvalid} />
              <EffectiveMode status={status} />
              <Support status={status} />
              <BalanceBars
                balance={status.balance}
                settings={status.settings}
                auto={status.effectiveMode === 'auto'}
              />
              <Recommendations status={status} stale={!!error} />
              <PlacementActions
                connectionId={connectionId}
                pausedAt={status.pausedAt}
                settings={status.settings}
                mode={status.effectiveMode}
                storedMode={status.mode}
              />
              <Button size="sm" variant="outline" onClick={() => setPolicyOpen(true)}>
                {canMutate ? 'Edit policy' : 'View policy'}
              </Button>
              <ShardAwarePolicyDrawer
                connectionId={connectionId}
                open={policyOpen}
                onOpenChange={setPolicyOpen}
                settings={status.settings}
                version={status.policyVersion}
                autoOn={status.mode === 'auto'}
                onSave={savePolicy}
              />
            </>
          )}
        </CardContent>
      </Card>
      {status && (
        <RebalanceSuggestion
          connectionId={connectionId}
          mode={status.effectiveMode}
          runnable={!error}
        />
      )}
    </>
  );
}
