import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  OUTCOME_DEFAULT_LIMIT,
  OUTCOME_DEFAULT_WINDOW_MS,
  OUTCOME_MAX_LIMIT,
  OUTCOME_MAX_WINDOW_MS,
  type OutcomeListParams,
  type OutcomePage,
  type OutcomeRecord,
  type OutcomeSourceStatus,
  type OutcomeSummary,
  type OutcomeSummaryScope,
} from '@betterdb/shared';
import { ConnectionRegistry } from '@app/connections/connection-registry.service';
import type { StoragePort } from '@app/common/interfaces/storage-port.interface';
import { LicenseService } from '@proprietary/licenses';
import {
  compareOutcomes,
  decodeOutcomeCursor,
  encodeOutcomeCursor,
  OutcomeParamsError,
} from './outcome-cursor';
import { OUTCOME_SOURCES, type OutcomeSource } from './outcome-source';
import { summarise } from './outcome-summary';

interface OutcomeWindow {
  from: number;
  to: number;
}

interface OutcomeRead {
  records: OutcomeRecord[];
  sources: OutcomeSourceStatus[];
  failures: string[];
}

const READ_FAILED = 'The stored history could not be read';

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function outcomeWindow(from: number | undefined, to: number | undefined, now: number): OutcomeWindow {
  const end = to ?? now;
  const start = from ?? Math.max(0, end - OUTCOME_DEFAULT_WINDOW_MS);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < 0) {
    throw new OutcomeParamsError('from and to must be whole numbers from 0');
  }
  if (start > end) throw new OutcomeParamsError('from must not be after to');
  if (end - start > OUTCOME_MAX_WINDOW_MS) {
    throw new OutcomeParamsError('The window must not be longer than 366 days');
  }
  return { from: start, to: end };
}

function pageLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return OUTCOME_DEFAULT_LIMIT;
  return Math.min(Math.max(Math.floor(limit), 1), OUTCOME_MAX_LIMIT);
}

@Injectable()
export class OutcomesService {
  private readonly logger = new Logger(OutcomesService.name);

  constructor(
    @Inject(OUTCOME_SOURCES) private readonly sources: OutcomeSource[],
    @Inject('STORAGE_CLIENT') private readonly storage: StoragePort,
    @Optional() private readonly license?: LicenseService,
    @Optional() private readonly registry?: ConnectionRegistry,
  ) {}

  // Agent connections live only in the registry, and storage still holds auto-registered
  // cluster members that were retired, so the registry is the list to count over.
  private async connectionIds(): Promise<string[]> {
    if (this.registry) return this.registry.list().map((connection) => connection.id);
    return (await this.storage.getConnections()).map((connection) => connection.id);
  }

  async list(
    connectionId: string,
    params: OutcomeListParams,
    now: number = Date.now(),
  ): Promise<OutcomePage> {
    const window = outcomeWindow(params.from, params.to, now);
    const after = params.cursor ? decodeOutcomeCursor(params.cursor) : null;
    const limit = pageLimit(params.limit);
    await this.license?.ensureValidated();
    const read = await this.read(connectionId, window, now);
    this.warnFailures(read.failures);
    const kinds = params.kinds?.length ? new Set(params.kinds) : null;
    const verdicts = params.verdicts?.length ? new Set(params.verdicts) : null;
    const matching = read.records.filter(
      (record) =>
        (!kinds || kinds.has(record.kind)) &&
        (!verdicts || verdicts.has(record.verdict)) &&
        (!after || compareOutcomes(record, after) > 0),
    );
    const items = matching.slice(0, limit);
    return {
      items,
      nextCursor: matching.length > limit ? encodeOutcomeCursor(items[items.length - 1]) : null,
      sources: read.sources,
      ...window,
    };
  }

  async summary(
    scope: OutcomeSummaryScope,
    connectionId: string | null,
    from?: number,
    to?: number,
    now: number = Date.now(),
  ): Promise<OutcomeSummary> {
    const window = outcomeWindow(from, to, now);
    await this.license?.ensureValidated();
    if (scope === 'connection') {
      if (!connectionId) throw new OutcomeParamsError('A connection is required');
      const read = await this.read(connectionId, window, now);
      this.warnFailures(read.failures);
      return summarise(read.records, { ...window, scope, connections: 1 }, read.sources);
    }
    const connections = await this.connectionIds();
    const records: Pick<OutcomeRecord, 'kind' | 'verdict'>[] = [];
    const seen = new Set<string>();
    const alreadyRead = new Set<string>();
    const failures: string[] = [];
    let sources: OutcomeSourceStatus[] | null = null;
    for (const id of connections) {
      const read = await this.read(id, window, now, alreadyRead);
      for (const { id, kind, verdict } of read.records) {
        if (seen.has(id)) continue;
        seen.add(id);
        records.push({ kind, verdict });
      }
      failures.push(...read.failures);
      sources = sources
        ? sources.map((status, index) => mergedStatus(status, read.sources[index]))
        : read.sources;
    }
    this.warnFailures(failures);
    return summarise(
      records,
      { ...window, scope, connections: connections.length },
      sources ?? this.sources.map((source) => this.idleStatus(source)),
    );
  }

  private warnFailures(failures: string[]): void {
    if (failures.length > 0) this.logger.warn(`Could not read outcomes: ${failures.join('; ')}`);
  }

  private idleStatus(source: OutcomeSource): OutcomeSourceStatus {
    return { source: source.source, available: this.licensed(source), truncated: false, error: null };
  }

  private licensed(source: OutcomeSource): boolean {
    return this.license?.hasFeature(source.feature) === true;
  }

  // `alreadyRead` spans the connections of one summary: a history that several connections
  // share (a cluster's slot moves, stored under its seed) is read once, not once per member.
  private async read(
    connectionId: string,
    window: OutcomeWindow,
    now: number,
    alreadyRead?: Set<string>,
  ): Promise<OutcomeRead> {
    const available = this.sources.map((source) => this.licensed(source));
    const settled = await Promise.allSettled(
      this.sources.map((source, index) => {
        if (!available[index]) return Promise.resolve({ records: [], truncated: false });
        if (alreadyRead) {
          const key = `${source.source}:${source.storedUnder?.(connectionId) ?? connectionId}`;
          if (alreadyRead.has(key)) return Promise.resolve({ records: [], truncated: false });
          alreadyRead.add(key);
        }
        return source.read(connectionId, window.from, window.to, now);
      }),
    );
    const failures: string[] = [];
    const records: OutcomeRecord[] = [];
    const sources = this.sources.map((source, index): OutcomeSourceStatus => {
      const result = settled[index];
      if (result.status === 'rejected') {
        failures.push(`${source.source} of connection ${connectionId}: ${errorText(result.reason)}`);
        return { source: source.source, available: true, truncated: false, error: READ_FAILED };
      }
      records.push(
        ...result.value.records.filter(
          (record) => record.startedAt >= window.from && record.startedAt <= window.to,
        ),
      );
      return {
        source: source.source,
        available: available[index],
        truncated: result.value.truncated,
        error: null,
      };
    });
    records.sort(compareOutcomes);
    return { records, sources, failures };
  }
}

function mergedStatus(a: OutcomeSourceStatus, b: OutcomeSourceStatus): OutcomeSourceStatus {
  return {
    source: a.source,
    available: a.available && b.available,
    truncated: a.truncated || b.truncated,
    error: a.error ?? b.error,
  };
}
