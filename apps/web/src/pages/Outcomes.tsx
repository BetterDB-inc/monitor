import { useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  OUTCOME_ACTION_KINDS,
  OUTCOME_SOURCE_CAP,
  OUTCOME_VERDICTS,
  type OutcomeActionKind,
  type OutcomeRecord,
  type OutcomeSourceStatus,
  type OutcomeSummaryScope,
  type OutcomeVerdict,
} from '@betterdb/shared';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ConnectionLink } from '../components/ConnectionLink';
import {
  formatOutcomeValue,
  OUTCOME_KIND_LABELS,
  OUTCOME_SOURCE_LABELS,
  OUTCOME_VERDICT_DISPLAY,
  type OutcomeTone,
} from '../components/pages/outcomes/outcome-display';
import { useOutcomes, useOutcomeSummary } from '../hooks/useOutcomes';
import { formatTimeAgo } from '../lib/formatters';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

const RANGES = [
  { value: '24h', label: 'Last 24 hours', ms: DAY_MS },
  { value: '7d', label: 'Last 7 days', ms: 7 * DAY_MS },
  { value: '30d', label: 'Last 30 days', ms: 30 * DAY_MS },
  { value: '90d', label: 'Last 90 days', ms: 90 * DAY_MS },
] as const;

type RangeValue = (typeof RANGES)[number]['value'];

const DEFAULT_RANGE: RangeValue = '30d';

const BADGE_VARIANTS: Record<OutcomeTone, BadgeProps['variant']> = {
  success: 'success',
  neutral: 'outline',
  danger: 'destructive',
  warning: 'warning',
  info: 'secondary',
};

const SOURCE_LOCKED_TEXT =
  'Outcomes are recorded for slot moves, cache proposals and bulk deletes, which need a Pro licence.';

function listParam<T extends string>(value: string | null, allowed: readonly T[]): T[] {
  if (!value) return [];
  return value.split(',').filter((item): item is T => allowed.includes(item as T));
}

function rangeOf(value: string | null): (typeof RANGES)[number] {
  return RANGES.find((range) => range.value === value) ?? RANGES.find((range) => range.value === DEFAULT_RANGE)!;
}

function scopeOf(value: string | null): OutcomeSummaryScope {
  return value === 'all' ? 'all' : 'connection';
}

function toggled<T>(list: T[], item: T): T[] {
  return list.includes(item) ? list.filter((each) => each !== item) : [...list, item];
}

function Tile({ label, value, note }: { label: string; value: string | number; note?: string }) {
  return (
    <Card>
      <CardContent className="pt-6">
        <div className="text-2xl font-bold">{value}</div>
        <div className="text-sm text-muted-foreground">{label}</div>
        {note && <div className="text-xs text-muted-foreground mt-1">{note}</div>}
      </CardContent>
    </Card>
  );
}

function mergedSources(reads: OutcomeSourceStatus[][]): OutcomeSourceStatus[] {
  const merged = new Map<OutcomeSourceStatus['source'], OutcomeSourceStatus>();
  for (const status of reads.flat()) {
    const known = merged.get(status.source);
    merged.set(
      status.source,
      known
        ? {
            source: status.source,
            available: known.available && status.available,
            truncated: known.truncated || status.truncated,
            error: known.error ?? status.error,
          }
        : status,
    );
  }
  return [...merged.values()];
}

function sourceNotices(sources: OutcomeSourceStatus[]): string[] {
  return sources.flatMap((status) => {
    const label = OUTCOME_SOURCE_LABELS[status.source];
    if (!status.available) return [`${label} outcomes need a Pro licence.`];
    const notices: string[] = [];
    if (status.error) notices.push(`${label} outcomes could not be read: ${status.error}.`);
    if (status.truncated) {
      notices.push(
        `Showing the most recent ${OUTCOME_SOURCE_CAP.toLocaleString('en-US')} ${label.toLowerCase()} changes in this period.`,
      );
    }
    return notices;
  });
}

function ResultCell({ record }: { record: OutcomeRecord }) {
  const metric = record.metric;
  if (!metric) return <span className="text-muted-foreground">—</span>;
  const value = (number: number | null) =>
    number === null ? '—' : formatOutcomeValue(number, metric.unit);
  if (metric.unit === 'keys') {
    return (
      <div title={metric.label}>
        {value(metric.measured)} of {value(metric.before)} keys deleted
      </div>
    );
  }
  const unit = '';
  return (
    <div title={metric.label}>
      <div>
        {value(metric.before)} → {value(metric.measured)}
        {unit}
      </div>
      {metric.projected !== null && (
        <div className="text-xs text-muted-foreground">projected {value(metric.projected)}</div>
      )}
    </div>
  );
}

function actorText(record: OutcomeRecord): string {
  if (record.actor?.email) return record.actor.email;
  if (record.trigger === 'automatic') return 'System';
  if (record.actor?.userId) return record.actor.userId;
  return '—';
}

function ToggleGroup<T extends string>({
  label,
  options,
  selected,
  labelOf,
  onToggle,
}: {
  label: string;
  options: readonly T[];
  selected: T[];
  labelOf: (option: T) => string;
  onToggle: (option: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap items-center gap-1">
      <span className="text-sm text-muted-foreground mr-1">{label}</span>
      {options.map((option) => {
        const on = selected.includes(option);
        return (
          <Button
            key={option}
            type="button"
            size="sm"
            variant={on ? 'default' : 'outline'}
            aria-pressed={on}
            onClick={() => onToggle(option)}
          >
            {labelOf(option)}
          </Button>
        );
      })}
    </div>
  );
}

export function Outcomes() {
  const [searchParams, setSearchParams] = useSearchParams();
  const range = rangeOf(searchParams.get('range'));
  const scope = scopeOf(searchParams.get('scope'));
  const kindParam = searchParams.get('kind');
  const verdictParam = searchParams.get('verdict');
  const kinds = useMemo(() => listParam(kindParam, OUTCOME_ACTION_KINDS), [kindParam]);
  const verdicts = useMemo(() => listParam(verdictParam, OUTCOME_VERDICTS), [verdictParam]);

  const summary = useOutcomeSummary({ rangeMs: range.ms, scope });
  const listParams = useMemo(
    () => ({
      rangeMs: range.ms,
      ...(kinds.length > 0 ? { kinds } : {}),
      ...(verdicts.length > 0 ? { verdicts } : {}),
    }),
    [range.ms, kinds, verdicts],
  );
  const outcomes = useOutcomes(listParams);

  const setParam = (name: string, value: string | null) => {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (value === null || value === '') next.delete(name);
        else next.set(name, value);
        return next;
      },
      { replace: true },
    );
  };

  const pages = outcomes.data?.pages ?? [];
  const items = pages.flatMap((page) => page.items);
  const data = summary.data;
  const sources = mergedSources([...pages.map((page) => page.sources), data?.sources ?? []]);
  const notices = sourceNotices(sources);
  const allLocked = sources.length > 0 && sources.every((status) => !status.available);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">Outcomes</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Every change BetterDB made to this database, and whether it helped.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-4">
        <label className="flex items-center gap-2 text-sm">
          <span className="text-muted-foreground">Period</span>
          <select
            aria-label="Period"
            className="border rounded px-2 py-1 text-sm bg-background"
            value={range.value}
            onChange={(event) =>
              setParam('range', event.target.value === DEFAULT_RANGE ? null : event.target.value)
            }
          >
            {RANGES.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <ToggleGroup<OutcomeSummaryScope>
          label="Summary"
          options={['connection', 'all']}
          selected={[scope]}
          labelOf={(option) => (option === 'all' ? 'All connections' : 'This connection')}
          onToggle={(option) => setParam('scope', option === 'all' ? 'all' : null)}
        />
      </div>
      <div className="flex flex-col gap-2">
        <ToggleGroup<OutcomeActionKind>
          label="Kind"
          options={OUTCOME_ACTION_KINDS}
          selected={kinds}
          labelOf={(option) => OUTCOME_KIND_LABELS[option]}
          onToggle={(option) => setParam('kind', toggled(kinds, option).join(','))}
        />
        <ToggleGroup<OutcomeVerdict>
          label="Verdict"
          options={OUTCOME_VERDICTS}
          selected={verdicts}
          labelOf={(option) => OUTCOME_VERDICT_DISPLAY[option].label}
          onToggle={(option) => setParam('verdict', toggled(verdicts, option).join(','))}
        />
      </div>

      {summary.isLoading && <Skeleton className="h-24 w-full" />}
      {summary.error && (
        <p className="text-sm text-[color:var(--chart-critical)]">
          Failed to load the summary: {summary.error.message}
        </p>
      )}
      {data && (
        <div className="grid grid-cols-2 md:grid-cols-5 gap-4" data-testid="outcome-tiles">
          <Tile label="Changes made" value={data.total} />
          <Tile
            label="Improved"
            value={data.byVerdict.improved}
            note={
              data.improvedShare === null
                ? undefined
                : `${Math.round(data.improvedShare * 100)}% of judged changes`
            }
          />
          <Tile label="No change" value={data.byVerdict.no_change} />
          <Tile label="Worse or reverted" value={data.byVerdict.worse + data.byVerdict.reverted} />
          <Tile label="Not measured" value={data.byVerdict.not_measured} />
        </div>
      )}

      {notices.length > 0 && (
        <ul className="space-y-1 text-sm text-muted-foreground" aria-label="Source notices">
          {notices.map((notice) => (
            <li key={notice}>{notice}</li>
          ))}
        </ul>
      )}

      {outcomes.isLoading && <Skeleton className="h-48 w-full" />}
      {outcomes.error && (
        <p className="text-sm text-[color:var(--chart-critical)]">
          Failed to load outcomes: {outcomes.error.message}
        </p>
      )}

      {!outcomes.isLoading && !outcomes.error && items.length === 0 && (
        <EmptyState title={allLocked ? SOURCE_LOCKED_TEXT : 'No changes in this period.'} />
      )}

      {items.length > 0 && (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>When</TableHead>
              <TableHead>Change</TableHead>
              <TableHead>Result</TableHead>
              <TableHead>Verdict</TableHead>
              <TableHead>By</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map((record) => {
              const verdict = OUTCOME_VERDICT_DISPLAY[record.verdict];
              return (
                <TableRow key={record.id}>
                  <TableCell
                    className="text-xs text-muted-foreground whitespace-nowrap"
                    title={new Date(record.startedAt).toLocaleString()}
                  >
                    {formatTimeAgo(record.startedAt)}
                  </TableCell>
                  <TableCell>
                    <div className="text-xs text-muted-foreground">
                      {OUTCOME_KIND_LABELS[record.kind]}
                    </div>
                    <ConnectionLink to={record.link} className="hover:underline">
                      {record.title}
                    </ConnectionLink>
                    {record.detail && (
                      <div className="text-xs text-muted-foreground">{record.detail}</div>
                    )}
                  </TableCell>
                  <TableCell className="text-sm">
                    <ResultCell record={record} />
                  </TableCell>
                  <TableCell>
                    <Badge variant={BADGE_VARIANTS[verdict.tone]}>{verdict.label}</Badge>
                  </TableCell>
                  <TableCell className="text-xs">{actorText(record)}</TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}

      {outcomes.hasNextPage && (
        <div className="flex justify-center">
          <Button
            variant="outline"
            onClick={() => void outcomes.fetchNextPage()}
            disabled={outcomes.isFetchingNextPage}
          >
            {outcomes.isFetchingNextPage ? 'Loading…' : 'Load more'}
          </Button>
        </div>
      )}
    </div>
  );
}
