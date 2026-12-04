import {
  BadRequestException,
  Controller,
  Get,
  Inject,
  Optional,
  Query,
  Req,
} from '@nestjs/common';
import { ApiHeader, ApiOperation } from '@nestjs/swagger';
import {
  OUTCOME_ACTION_KINDS,
  OUTCOME_VERDICTS,
  type OutcomeListParams,
  type OutcomePage,
  type OutcomeRecord,
  type OutcomeSummary,
  type OutcomeSummaryScope,
} from '@betterdb/shared';
import { ConnectionId, CONNECTION_ID_HEADER } from '@app/common/decorators';
import { WORKSPACE_CONFIG, type WorkspaceConfig } from '@app/auth/workspace-config';
import type { RequestWithActor } from '@app/auth/guards/actor.guard';
import { OutcomeParamsError } from './outcome-cursor';
import { OutcomesService } from './outcomes.service';

const SCOPES: readonly OutcomeSummaryScope[] = ['connection', 'all'];

type OutcomeRequest = Pick<RequestWithActor, 'actor'>;

function wholeNumber(value: unknown, name: string, min: number): number | undefined {
  if (value === undefined || value === '') return undefined;
  const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    throw new BadRequestException(`${name} must be a whole number from ${min}`);
  }
  return parsed;
}

function once(value: unknown, name: string): string | undefined {
  if (value !== undefined && typeof value !== 'string') {
    throw new BadRequestException(`${name} must be given once`);
  }
  return value === '' ? undefined : value;
}

function listOf<T extends string>(value: unknown, name: string, allowed: readonly T[]): T[] | undefined {
  if (value !== undefined && typeof value !== 'string') {
    throw new BadRequestException(`${name} must be given once, as a comma-separated list`);
  }
  if (value === undefined || value === '') return undefined;
  const items = value.split(',');
  if (items.some((item) => !allowed.includes(item as T))) {
    throw new BadRequestException(`${name} must be among: ${allowed.join(', ')}`);
  }
  return items as T[];
}

// `range` is a period that ends now, by the server's clock: a browser whose clock is off asks
// for "the last 24 hours" and gets exactly that. Both ends come from one reading of the clock,
// so the period is exactly as long as asked. An explicit `from` or `to` wins over it.
function windowOf(
  from: number | undefined,
  to: number | undefined,
  range: unknown,
): { from: number | undefined; to: number | undefined } {
  const rangeMs = wholeNumber(once(range, 'range'), 'range', 1);
  if (rangeMs === undefined || from !== undefined || to !== undefined) return { from, to };
  const now = Date.now();
  return { from: Math.max(0, now - rangeMs), to: now };
}

function parseListQuery(query: Record<string, unknown> | undefined): OutcomeListParams {
  const { from, to, range, kind, verdict, cursor, limit } = query ?? {};
  const params: OutcomeListParams = {};
  const kinds = listOf(kind, 'kind', OUTCOME_ACTION_KINDS);
  const verdicts = listOf(verdict, 'verdict', OUTCOME_VERDICTS);
  const after = once(cursor, 'cursor');
  const { from: fromMs, to: toMs } = windowOf(
    wholeNumber(once(from, 'from'), 'from', 0),
    wholeNumber(once(to, 'to'), 'to', 0),
    range,
  );
  const pageSize = wholeNumber(once(limit, 'limit'), 'limit', 1);
  if (kinds) params.kinds = kinds;
  if (verdicts) params.verdicts = verdicts;
  if (after !== undefined) params.cursor = after;
  if (fromMs !== undefined) params.from = fromMs;
  if (toMs !== undefined) params.to = toMs;
  if (pageSize !== undefined) params.limit = pageSize;
  return params;
}

function parseScope(value: unknown): OutcomeSummaryScope {
  const scope = once(value, 'scope');
  if (scope === undefined) return 'connection';
  if (!SCOPES.includes(scope as OutcomeSummaryScope)) {
    throw new BadRequestException(`scope must be one of: ${SCOPES.join(', ')}`);
  }
  return scope as OutcomeSummaryScope;
}

function withoutEmail(record: OutcomeRecord): OutcomeRecord {
  if (!record.actor) return record;
  const { userId, email } = record.actor;
  return {
    ...record,
    actor: { ...record.actor, email: null, userId: email !== null && userId === email ? 'unknown' : userId },
  };
}

async function answered<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (err) {
    if (err instanceof OutcomeParamsError) throw new BadRequestException(err.message);
    throw err;
  }
}

@Controller('outcomes')
export class OutcomesController {
  constructor(
    private readonly outcomes: OutcomesService,
    @Optional() @Inject(WORKSPACE_CONFIG) private readonly workspace?: WorkspaceConfig,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Changes BetterDB made to a connection and whether they helped, newest first' })
  @ApiHeader({ name: CONNECTION_ID_HEADER, required: true, description: 'Connection ID' })
  async list(
    @ConnectionId({ required: true }) connectionId: string,
    @Query() query: Record<string, unknown>,
    @Req() request: OutcomeRequest,
  ): Promise<OutcomePage> {
    const params = parseListQuery(query);
    const page = await answered(() => this.outcomes.list(connectionId, params));
    if (this.workspace?.mode === 'disabled' || request.actor?.role === 'admin') return page;
    return { ...page, items: page.items.map(withoutEmail) };
  }

  @Get('summary')
  @ApiOperation({ summary: 'Counts of changes and verdicts for one connection or all connections' })
  @ApiHeader({
    name: CONNECTION_ID_HEADER,
    required: false,
    description: 'Connection ID, required unless scope is all',
  })
  summary(
    @ConnectionId() connectionId: string | undefined,
    @Query() query: Record<string, unknown>,
  ): Promise<OutcomeSummary> {
    const { from, to, range, scope } = query ?? {};
    const parsedScope = parseScope(scope);
    const { from: fromMs, to: toMs } = windowOf(
      wholeNumber(once(from, 'from'), 'from', 0),
      wholeNumber(once(to, 'to'), 'to', 0),
      range,
    );
    if (parsedScope === 'connection' && !connectionId) {
      throw new BadRequestException(
        `Missing required header: ${CONNECTION_ID_HEADER}. Please select a connection.`,
      );
    }
    return answered(() =>
      this.outcomes.summary(parsedScope, connectionId ?? null, fromMs, toMs),
    );
  }
}
