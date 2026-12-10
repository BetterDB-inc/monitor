import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  CartesianGrid,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  SCALE_CPU_SOURCE_LABELS,
  SCALE_IN_MEMORY_HEADROOM,
  SCALE_SNOOZE_DAYS,
  scaleTitle,
  type ScaleDirection,
  type ScaleEvaluation,
  type ScaleInRead,
  type ScaleRecommendation,
  type ScaleRecommendationSettings,
  type ScaleRecommendationView,
  type ScaleSeriesPoint,
  type ScaleSnoozeDays,
} from '@betterdb/shared';
import { ApiError } from '../../api/client';
import { useCanMutate } from '../../hooks/useCanMutate';
import { useScaleRecommendation } from '../../hooks/useScaleRecommendation';
import { formatBytes } from '../../lib/utils';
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
import { Switch } from '../ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table';
import {
  SCALE_IN_RULE,
  STATE_LABELS,
  communitySentence,
  historyLine,
  noteText,
  outcomeSentence,
  percent,
  ruleSentences,
  scaleInBlockerText,
  scaleInMeasureLines,
  stateSentence,
} from './scale-recommendation-text';

const DOCS_URL = 'https://docs.betterdb.com/scaling-recommendation.html';
const HOT_KEY_DOCS_URL = 'https://docs.betterdb.com/anomaly-detection.html';

function errorText(error: unknown): string {
  if (error instanceof ApiError && typeof error.payload === 'object' && error.payload !== null) {
    const { errors } = error.payload as { errors?: unknown };
    if (Array.isArray(errors) && errors.every((each) => typeof each === 'string')) {
      return errors.join(' ');
    }
  }
  return error instanceof Error ? error.message : String(error);
}

function Links() {
  return (
    <p className="text-muted-foreground">
      See also <Link className="underline" to="/scaling-readiness">Scaling Readiness</Link> for the
      headroom of each node, and the{' '}
      <Link className="underline" to="/cache-simulator">Cache Size Simulator</Link> for node types
      and sizing.{' '}
      <a className="underline" href={DOCS_URL} target="_blank" rel="noreferrer">
        How this works
      </a>
    </p>
  );
}

function LoadChart({
  series,
  settings,
}: {
  series: ScaleSeriesPoint[];
  settings: ScaleRecommendationSettings;
}) {
  if (series.length === 0) return null;
  const data = series.map((point) => ({
    time: new Date(point.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    cpuAvg: point.cpuAvg === null ? null : point.cpuAvg * 100,
    cpuMax: point.cpuMax === null ? null : point.cpuMax * 100,
    memoryAvg: point.memoryAvg === null ? null : point.memoryAvg * 100,
    memoryMax: point.memoryMax === null ? null : point.memoryMax * 100,
  }));
  return (
    <div aria-label="Load over the window" role="img">
      <ResponsiveContainer width="100%" height={220}>
        <LineChart data={data}>
          <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
          <XAxis dataKey="time" minTickGap={40} />
          <YAxis domain={[0, 100]} tickFormatter={(value: number) => `${value}%`} width={48} />
          <Tooltip
            contentStyle={{ backgroundColor: 'var(--popover)', border: '1px solid var(--border)', borderRadius: 8, color: 'var(--popover-foreground)' }}
            formatter={(value) => `${Number(value).toFixed(0)}%`}
          />
          <Line dataKey="cpuAvg" name="CPU average" stroke="var(--chart-1)" dot={false} isAnimationActive={false} />
          <Line dataKey="cpuMax" name="CPU busiest" stroke="var(--chart-1)" strokeDasharray="4 4" dot={false} isAnimationActive={false} />
          <Line dataKey="memoryAvg" name="Memory average" stroke="var(--chart-2)" dot={false} isAnimationActive={false} />
          <Line dataKey="memoryMax" name="Memory busiest" stroke="var(--chart-2)" strokeDasharray="4 4" dot={false} isAnimationActive={false} />
          <ReferenceLine y={settings.cpuAvgPercent} stroke="var(--destructive)" label={{ value: `Average line ${settings.cpuAvgPercent}%`, position: 'insideTopLeft' }} />
          <ReferenceLine y={settings.cpuMaxPercent} stroke="var(--muted-foreground)" strokeDasharray="4 4" label={{ value: `Busiest line ${settings.cpuMaxPercent}%`, position: 'insideTopRight' }} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

function PrimariesTable({ evaluation }: { evaluation: ScaleEvaluation }) {
  if (evaluation.primaries.length === 0) return null;
  return (
    <Table aria-label="Primaries">
      <TableHeader>
        <TableRow>
          <TableHead>Primary</TableHead>
          <TableHead>CPU</TableHead>
          <TableHead>CPU source</TableHead>
          <TableHead>Memory</TableHead>
          <TableHead>Policy</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {evaluation.primaries.map((primary) => (
          <TableRow key={primary.nodeId}>
            <TableCell className="font-mono text-xs">{primary.address}</TableCell>
            <TableCell>{percent(primary.cpuBusy)}</TableCell>
            <TableCell>
              {SCALE_CPU_SOURCE_LABELS[primary.cpuSource]}
              {primary.cpuSource === 'none' && primary.ioThreadsActive ? ' (I/O threads on)' : ''}
            </TableCell>
            <TableCell>
              {primary.maxmemory > 0
                ? `${percent(primary.memoryShare)} of ${formatBytes(primary.maxmemory)}`
                : primary.usedMemory === null
                  ? 'could not be read, no limit'
                  : `${formatBytes(primary.usedMemory)}, no limit`}
            </TableCell>
            <TableCell>{primary.maxmemoryPolicy}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function ContextLine({ evaluation }: { evaluation: ScaleEvaluation }) {
  const context = evaluation.context;
  if (!context) return null;
  const parts = [
    `${Math.round(context.opsPerSec).toLocaleString()} ops/s`,
    `${context.connectedClients.toLocaleString()} clients`,
  ];
  if (context.evictedPerSec !== null) parts.push(`${context.evictedPerSec.toFixed(1)} evictions/s`);
  if (context.eventLoopBusy !== null) parts.push(`event loop up to ${percent(context.eventLoopBusy)} busy`);
  return <p className="text-muted-foreground">{`Now: ${parts.join(', ')}.`}</p>;
}

function WhyNot({ evaluation }: { evaluation: ScaleEvaluation }) {
  const lines: string[] = [];
  if (!evaluation.cpu.ran) {
    lines.push(
      evaluation.cpu.notRunReason === 'io_threads'
        ? 'The CPU rule does not run: I/O threads are on and the server is older than Valkey 9.1, so CPU time reads near 100% while the node has room. Memory is still checked.'
        : 'The CPU rule does not run: fewer than half of the primaries report a usable CPU reading.',
    );
  }
  if (evaluation.memory.leftOutReason === 'eviction_policy') {
    lines.push('Memory does not trigger on a cluster with an eviction policy: the cache is full by design.');
  }
  return (
    <>
      {lines.map((line) => (
        <p key={line} className="text-muted-foreground">
          {line}
        </p>
      ))}
    </>
  );
}

function ScaleOutEvidence({
  record,
  windowMinutes,
}: {
  record: ScaleRecommendation;
  windowMinutes: number;
}) {
  const projection = record.evidence.projection;
  const notes = record.evidence.notes.filter((note) => note !== 'slot_stats_off');
  return (
    <>
      <ul aria-label="Why" className="list-disc pl-5">
        {ruleSentences(record, windowMinutes).map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      {record.uncappedTarget > record.targetShards && (
        <p>{`The load needs ${record.uncappedTarget} shards, more than double the current ${record.currentShards}. The target is capped at ${record.targetShards}.`}</p>
      )}
      {projection && (
        <p>
          {`After the change: CPU average about ${percent(projection.cpuAvgAfter)}, memory about ${percent(projection.memoryAvgAfter)}`}
          {projection.commandCpuPerShardAfter !== null
            ? `, command CPU about ${percent(projection.commandCpuPerShardAfter / 1_000_000)} of a core per shard`
            : ''}
          {'.'}
        </p>
      )}
      <p className="text-muted-foreground">
        This assumes the load spreads evenly across shards. CPU that is not command execution
        (replication, persistence, client handling) does not shrink with more shards. Only primaries
        are read, so reads served by replicas are not counted. BetterDB does not change the shard
        count.
      </p>
      {notes.length > 0 && (
        <ul aria-label="Notes" className="list-disc pl-5 text-muted-foreground">
          {notes.map((note) => (
            <li key={note}>{noteText(note, record.evidence.hotKeys)}</li>
          ))}
        </ul>
      )}
    </>
  );
}

function ScaleInEvidence({ read, targetPercent }: { read: ScaleInRead; targetPercent: number }) {
  const projection = read.projection;
  const fit = read.memoryFit;
  return (
    <>
      <p>{SCALE_IN_RULE}</p>
      <ul aria-label="Last 14 days" className="list-disc pl-5">
        {scaleInMeasureLines(read).map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      {projection && (
        <p>{`With one shard fewer, the cluster average at the busiest hour would be about ${percent(projection.cpuAvgAfter)} CPU and ${percent(projection.memoryAvgAfter)} memory, and the busiest primary about ${percent(projection.cpuMaxAfter)} CPU and ${percent(projection.memoryMaxAfter)} memory. The average must stay under the ${targetPercent}% target, and neither may reach the scale-out lines.`}</p>
      )}
      {fit && (
        <p>{`Memory check, tightest primary ${fit.address}: it holds ${formatBytes(fit.usedMemory)}. The other primaries have ${formatBytes(fit.freeOnRest)} free; ${SCALE_IN_MEMORY_HEADROOM} times its data is ${formatBytes(fit.needed)}.`}</p>
      )}
      <p className="text-muted-foreground">
        This assumes the load spreads evenly across the remaining shards. Only primaries are read.
        Remove one shard at a time. BetterDB does not change the shard count.
      </p>
    </>
  );
}

// Why one shard fewer is not offered, while scale in is on.
function ScaleInWhyNot({ read, targetPercent }: { read: ScaleInRead; targetPercent: number }) {
  if (read.recommended) return null;
  return (
    <div className="space-y-1">
      <p>Scale in: one shard fewer is not recommended.</p>
      <ul aria-label="Why not scale in" className="list-disc pl-5 text-muted-foreground">
        {read.blockers.map((blocker) => (
          <li key={blocker}>{scaleInBlockerText(blocker, read, targetPercent)}</li>
        ))}
      </ul>
    </div>
  );
}

function Recommended({
  view,
  record,
  canMutate,
  onSnooze,
  onUnsnooze,
  busy,
}: {
  view: ScaleRecommendationView;
  record: ScaleRecommendation;
  canMutate: boolean;
  onSnooze: () => void;
  onUnsnooze: () => void;
  busy: boolean;
}) {
  return (
    <div className="space-y-2">
      {record.snooze && (
        <p className="text-muted-foreground">
          {`Snoozed until ${new Date(record.snooze.until).toLocaleString()}`}
          {record.snooze.note ? `: ${record.snooze.note}` : '.'}
          {record.direction === 'out'
            ? ` It ends early if the target rises above ${record.snooze.target}.`
            : ` It ends early if the target falls below ${record.snooze.target}.`}
        </p>
      )}
      {record.direction === 'in' && record.evidence.scaleIn ? (
        <ScaleInEvidence
          read={record.evidence.scaleIn}
          targetPercent={view.settings.targetPercent}
        />
      ) : (
        <ScaleOutEvidence record={record} windowMinutes={view.settings.windowMinutes} />
      )}
      {canMutate && (
        <div className="flex gap-2">
          {record.snooze ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={onUnsnooze}>
              End snooze
            </Button>
          ) : (
            <Button size="sm" variant="outline" disabled={busy} onClick={onSnooze}>
              Snooze
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

function SnoozeDialog({
  direction,
  onClose,
  onConfirm,
  busy,
  error,
}: {
  direction: ScaleDirection;
  onClose: () => void;
  onConfirm: (days: ScaleSnoozeDays, note: string) => void;
  busy: boolean;
  error: Error | null;
}) {
  const [days, setDays] = useState<ScaleSnoozeDays>(7);
  const [note, setNote] = useState('');
  return (
    <Dialog open onOpenChange={(next) => !busy && !next && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Snooze the recommendation</DialogTitle>
          <DialogDescription>
            A snoozed recommendation keeps updating, leaves the actions inbox and sends no webhook.
            {direction === 'in'
              ? ' It ends after the chosen number of days. It ends early if the target shard count falls.'
              : ' It ends early if the target shard count rises.'}
          </DialogDescription>
        </DialogHeader>
        <div role="group" aria-label="Snooze for" className="flex gap-2">
          {SCALE_SNOOZE_DAYS.map((each) => (
            <Button
              key={each}
              size="sm"
              variant={days === each ? 'default' : 'outline'}
              aria-pressed={days === each}
              onClick={() => setDays(each)}
            >
              {`${each} days`}
            </Button>
          ))}
        </div>
        <label className="space-y-1 text-sm">
          <span>Note (optional)</span>
          <Input aria-label="Note" maxLength={500} value={note} onChange={(event) => setNote(event.target.value)} />
        </label>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {errorText(error)}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={busy} onClick={() => onConfirm(days, note)}>
            Snooze
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type NumberKey = Exclude<keyof ScaleRecommendationSettings, 'enabled' | 'forecastDays' | 'scaleIn'>;

const SETTING_FIELDS: { key: NumberKey; label: string; hint: string }[] = [
  { key: 'cpuAvgPercent', label: 'CPU average (%)', hint: '30 to 95' },
  { key: 'cpuMaxPercent', label: 'CPU busiest primary (%)', hint: '30 to 99' },
  { key: 'cpuMaxAvgFloorPercent', label: 'CPU average floor with the busiest line (%)', hint: '30 to 99' },
  { key: 'memoryAvgPercent', label: 'Memory average (%)', hint: '30 to 95' },
  { key: 'memoryMaxPercent', label: 'Memory busiest primary (%)', hint: '30 to 99' },
  { key: 'memoryMaxAvgFloorPercent', label: 'Memory average floor with the busiest line (%)', hint: '30 to 99' },
  { key: 'windowMinutes', label: 'Window (minutes)', hint: '30 to 1440' },
  { key: 'targetPercent', label: 'Target after scaling (%)', hint: '30 to 65, below the average lines' },
];

function SettingsDialog({
  settings,
  canMutate,
  onClose,
  onSave,
  busy,
  error,
}: {
  settings: ScaleRecommendationSettings;
  canMutate: boolean;
  onClose: () => void;
  onSave: (settings: ScaleRecommendationSettings) => void;
  busy: boolean;
  error: Error | null;
}) {
  const [form, setForm] = useState<Record<string, string>>(() => ({
    ...Object.fromEntries(SETTING_FIELDS.map(({ key }) => [key, String(settings[key])])),
    forecastDays: settings.forecastDays === null ? '' : String(settings.forecastDays),
  }));
  const [enabled, setEnabled] = useState(settings.enabled);
  const [scaleIn, setScaleIn] = useState(settings.scaleIn);
  const save = () =>
    onSave({
      enabled,
      scaleIn,
      ...(Object.fromEntries(SETTING_FIELDS.map(({ key }) => [key, Number(form[key])])) as Record<
        NumberKey,
        number
      >),
      forecastDays: form.forecastDays.trim() === '' ? null : Number(form.forecastDays),
    });
  return (
    <Dialog open onOpenChange={(next) => !busy && !next && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Scaling recommendation settings</DialogTitle>
          <DialogDescription>
            Changing a line or the window evaluates the stored series again; no history is lost.
          </DialogDescription>
        </DialogHeader>
        <label className="flex items-center gap-2 text-sm">
          <Switch checked={enabled} disabled={!canMutate} onCheckedChange={setEnabled} aria-label="Enabled" />
          <span>Enabled</span>
        </label>
        <div className="grid grid-cols-2 gap-3">
          {SETTING_FIELDS.map(({ key, label, hint }) => (
            <label key={key} className="space-y-1 text-sm">
              <span>{label}</span>
              <Input
                aria-label={label}
                type="number"
                disabled={!canMutate}
                value={form[key]}
                onChange={(event) => setForm({ ...form, [key]: event.target.value })}
              />
              <span className="text-xs text-muted-foreground">{hint}</span>
            </label>
          ))}
          <label className="space-y-1 text-sm">
            <span>Memory forecast horizon (days)</span>
            <Input
              aria-label="Memory forecast horizon (days)"
              type="number"
              disabled={!canMutate}
              value={form.forecastDays}
              onChange={(event) => setForm({ ...form, forecastDays: event.target.value })}
            />
            <span className="text-xs text-muted-foreground">1 to 30, empty for off</span>
          </label>
        </div>
        <label className="flex items-start gap-2 text-sm">
          <Switch checked={scaleIn} disabled={!canMutate} onCheckedChange={setScaleIn} aria-label="Scale in" />
          <span>
            Scale in
            <span className="block text-xs text-muted-foreground">
              Recommend removing one shard when CPU and memory stay low for 14 days. Needs SQLite or
              PostgreSQL storage. Off by default.
            </span>
          </span>
        </label>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {errorText(error)}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {canMutate ? 'Cancel' : 'Close'}
          </Button>
          {canMutate && (
            <Button disabled={busy} onClick={save}>
              Save
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function History({ history }: { history: ScaleRecommendation[] }) {
  const past = history.filter((record) => record.status !== 'open');
  if (past.length === 0) return null;
  return (
    <details>
      <summary className="cursor-pointer">History</summary>
      <ul aria-label="Past recommendations" className="mt-2 list-disc pl-5 text-muted-foreground">
        {past.map((record) => (
          <li key={record.id}>{historyLine(record)}</li>
        ))}
      </ul>
    </details>
  );
}

function ProBody({
  view,
  history,
  hooks,
}: {
  view: ScaleRecommendationView;
  history: ScaleRecommendation[];
  hooks: ReturnType<typeof useScaleRecommendation>;
}) {
  const canMutate = useCanMutate();
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const evaluation = view.evaluation;
  const record = view.recommendation;
  const pending = view.pendingOutcome
    ? outcomeSentence(view.pendingOutcome, view.settings.windowMinutes)
    : null;
  const scaleIn = evaluation?.scaleIn ?? null;
  return (
    <>
      <p>
        {record?.direction === 'in'
          ? `${scaleTitle('in', record.currentShards, record.targetShards)}.`
          : stateSentence(evaluation, view.settings.windowMinutes)}
      </p>
      {record?.direction === 'in' && evaluation && evaluation.state !== 'ok' && (
        <p>{stateSentence(evaluation, view.settings.windowMinutes)}</p>
      )}
      {evaluation?.state === 'key_level' && (
        <p className="text-muted-foreground">
          See the{' '}
          <a className="underline" href={HOT_KEY_DOCS_URL} target="_blank" rel="noreferrer">
            hot key and hash tag advice
          </a>
          .
        </p>
      )}
      {record?.direction === 'out' && evaluation?.state !== 'recommended' && (
        <p className="text-muted-foreground">
          {`The open recommendation (${record.targetShards} shards) clears after 24 measured hours under the line.`}
        </p>
      )}
      {record?.direction === 'in' && scaleIn && !scaleIn.recommended && (
        <p className="text-muted-foreground">
          The open recommendation clears after 24 measured hours in which one shard fewer is not
          recommended.
        </p>
      )}
      {pending && <p>{pending}</p>}
      {record && (
        <Recommended
          view={view}
          record={record}
          canMutate={canMutate}
          busy={hooks.snooze.isPending || hooks.unsnooze.isPending}
          onSnooze={() => setSnoozeOpen(true)}
          onUnsnooze={() => hooks.unsnooze.mutate()}
        />
      )}
      {scaleIn && <ScaleInWhyNot read={scaleIn} targetPercent={view.settings.targetPercent} />}
      {evaluation && evaluation.state !== 'not_supported' && (
        <>
          <WhyNot evaluation={evaluation} />
          {evaluation.notes.includes('slot_stats_off') && (
            <p className="text-muted-foreground">{noteText('slot_stats_off')}</p>
          )}
          <LoadChart series={view.series} settings={view.settings} />
          <PrimariesTable evaluation={evaluation} />
          <ContextLine evaluation={evaluation} />
        </>
      )}
      <Button size="sm" variant="outline" onClick={() => setSettingsOpen(true)}>
        {canMutate ? 'Settings' : 'View settings'}
      </Button>
      <Links />
      <History history={history} />
      {snoozeOpen && (
        <SnoozeDialog
          direction={record?.direction ?? 'out'}
          busy={hooks.snooze.isPending}
          error={hooks.snooze.error}
          onClose={() => {
            hooks.snooze.reset();
            setSnoozeOpen(false);
          }}
          onConfirm={(days, note) =>
            hooks.snooze.mutate({ days, note }, { onSuccess: () => setSnoozeOpen(false) })
          }
        />
      )}
      {settingsOpen && (
        <SettingsDialog
          settings={view.settings}
          canMutate={canMutate}
          busy={hooks.saveSettings.isPending}
          error={hooks.saveSettings.error}
          onClose={() => {
            hooks.saveSettings.reset();
            setSettingsOpen(false);
          }}
          onSave={(settings) =>
            hooks.saveSettings.mutate(settings, { onSuccess: () => setSettingsOpen(false) })
          }
        />
      )}
    </>
  );
}

export function ScaleRecommendationCard({ connectionId }: { connectionId: string | undefined }) {
  const hooks = useScaleRecommendation(connectionId);
  const { read, error, history } = hooks;
  if (!connectionId) return null;
  // A recommendation to remove a shard exists once its record is open.
  const scaleIn =
    read?.tier === 'pro' ? read.recommendation?.direction === 'in' : read?.direction === 'in';
  const measured = read?.tier === 'pro' ? (read.evaluation?.state ?? null) : (read?.state ?? null);
  // It shows as recommended while scale out has nothing to say.
  const state = scaleIn && measured === 'ok' ? 'recommended' : measured;
  return (
    <Card role="region" aria-label="Scaling recommendation">
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2 text-lg">
          Scaling recommendation
          {state && (
            <Badge variant={state === 'recommended' ? 'warning' : 'secondary'}>
              {STATE_LABELS[state]}
            </Badge>
          )}
          {read?.tier === 'pro' && read.recommendation?.snooze && <Badge variant="outline">Snoozed</Badge>}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {!read && !error && <p className="text-muted-foreground">Reading the scaling recommendation…</p>}
        {!read && error && <p className="text-muted-foreground">Could not read the scaling recommendation.</p>}
        {read?.tier === 'community' && (
          <>
            <p>{communitySentence(read)}</p>
            <Links />
          </>
        )}
        {read?.tier === 'pro' && <ProBody view={read} history={history} hooks={hooks} />}
      </CardContent>
    </Card>
  );
}
