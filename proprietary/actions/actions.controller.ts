import {
  BadRequestException,
  Body,
  ForbiddenException,
  HttpException,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Optional,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiHeader, ApiOperation } from '@nestjs/swagger';
import {
  ACTION_KINDS,
  ACTION_MODES,
  type Action,
  type ActionKind,
  type ActionIgnoreView,
  type ActionKindStatus,
  type ActionMode,
  type ActionView,
  type InboxItem,
  type InboxPage,
  type OperatorDriftView,
} from '@betterdb/shared';
import { LicenseGuard, RequiresFeature, Feature } from '@proprietary/licenses';
import { ConnectionId, CONNECTION_ID_HEADER } from '@app/common/decorators';
import { WORKSPACE_CONFIG, type WorkspaceConfig } from '@app/auth/workspace-config';
import type { RequestWithActor } from '@app/auth/guards/actor.guard';
import { READ_ONLY_MESSAGE } from '@app/auth/guards/mutation.guard';
import { activityRecorded, markActivityRecorded } from '@app/activity/activity-actions';
import { actionActor, type ActionRequest } from './action-actor';
import type { ActionApproveOptions } from './action-kind';
import { OPERATOR_DRIFT, type OperatorDriftService } from './operators/operator-drift.service';
import { actionRefusal } from './action-http';
import { InboxCursorInvalid } from './inbox-sources';
import { ActionsService, REJECTED_REASON_MAX } from './actions.service';

type HttpRequest = Pick<RequestWithActor, 'actor' | 'ip'>;

const INBOX_LIMIT_MAX = 200;
const INBOX_LIMIT_DEFAULT = 50;

export function parseInboxQuery(query: Record<string, unknown> | undefined) {
  const { open, kind, cursor, limit } = query ?? {};
  for (const [name, value] of Object.entries({ open, kind, cursor, limit })) {
    if (value !== undefined && typeof value !== 'string') {
      throw new BadRequestException(`${name} must be given once`);
    }
  }
  if (open !== undefined && open !== 'true' && open !== 'false') {
    throw new BadRequestException('open must be true or false');
  }
  let pageSize = INBOX_LIMIT_DEFAULT;
  if (limit !== undefined && limit !== '') {
    pageSize = /^\d+$/.test(limit as string) ? Number(limit) : NaN;
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > INBOX_LIMIT_MAX) {
      throw new BadRequestException(`limit must be a whole number from 1 to ${INBOX_LIMIT_MAX}`);
    }
  }
  const kinds =
    typeof kind === 'string' && kind !== ''
      ? kind
          .split(',')
          .map((each) => each.trim())
          .filter(Boolean)
      : undefined;
  return {
    open: open !== 'false',
    kinds,
    cursor: typeof cursor === 'string' && cursor !== '' ? cursor : undefined,
    limit: pageSize,
  };
}

function parseMode(body: unknown): ActionMode {
  const mode =
    typeof body === 'object' && body !== null ? (body as { mode?: unknown }).mode : undefined;
  if (typeof mode !== 'string' || !ACTION_MODES.includes(mode as ActionMode)) {
    throw new BadRequestException(`mode must be one of: ${ACTION_MODES.join(', ')}`);
  }
  return mode as ActionMode;
}

// The connection's name, typed to turn on Auto.
function parseConfirmName(body: unknown): string | undefined {
  const name =
    typeof body === 'object' && body !== null
      ? (body as { confirmName?: unknown }).confirmName
      : undefined;
  return typeof name === 'string' ? name : undefined;
}

// The host:port the admin was shown, sent back to turn on Auto for it.
function parseConfirmAddress(body: unknown): string | undefined {
  const address =
    typeof body === 'object' && body !== null
      ? (body as { confirmAddress?: unknown }).confirmAddress
      : undefined;
  return typeof address === 'string' ? address : undefined;
}

// Only an admin sees who turned on Auto by email.
function kindShownTo(
  request: Pick<RequestWithActor, 'actor'>,
  status: ActionKindStatus,
): ActionKindStatus {
  if (!status.autoOptIn || request.actor?.role === 'admin' || !request.actor) return status;
  return { ...status, autoOptIn: { ...status.autoOptIn, email: null } };
}

function parseKind(kind: string): ActionKind {
  if (!ACTION_KINDS.includes(kind as ActionKind)) {
    throw new BadRequestException(`kind must be one of: ${ACTION_KINDS.join(', ')}`);
  }
  return kind as ActionKind;
}

function bodyObject(body: unknown): Record<string, unknown> {
  if (body === undefined || body === null) return {};
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestException('The body must be a JSON object');
  }
  return body as Record<string, unknown>;
}

function parseApprove(body: unknown): ActionApproveOptions {
  const { persist, value, patchAnyway, ...rest } = bodyObject(body);
  if (Object.keys(rest).length > 0) {
    throw new BadRequestException(`Unknown field: ${Object.keys(rest)[0]}`);
  }
  if (persist !== undefined && typeof persist !== 'boolean') {
    throw new BadRequestException('persist must be true or false');
  }
  if (patchAnyway !== undefined && typeof patchAnyway !== 'boolean') {
    throw new BadRequestException('patchAnyway must be true or false');
  }
  // The kind checks the value against the ones it offered.
  if (value !== undefined && (typeof value !== 'string' || value.length > 64)) {
    throw new BadRequestException('value must be text of at most 64 characters');
  }
  return {
    ...(persist !== undefined ? { persist } : {}),
    ...(value !== undefined ? { value: value as string } : {}),
    ...(patchAnyway !== undefined ? { patchAnyway } : {}),
  };
}

function parseReject(body: unknown): { reason?: string; ignore?: boolean } {
  const { reason, ignore, ...rest } = bodyObject(body);
  if (Object.keys(rest).length > 0) {
    throw new BadRequestException(`Unknown field: ${Object.keys(rest)[0]}`);
  }
  if (ignore !== undefined && typeof ignore !== 'boolean') {
    throw new BadRequestException('ignore must be true or false');
  }
  if (reason !== undefined && (typeof reason !== 'string' || reason.length > REJECTED_REASON_MAX)) {
    throw new BadRequestException(
      `reason must be text of at most ${REJECTED_REASON_MAX} characters`,
    );
  }
  return {
    ...(reason !== undefined ? { reason: reason as string } : {}),
    ...(ignore !== undefined ? { ignore } : {}),
  };
}

export function withoutEmail<T extends Action>(action: T): T {
  return action.approvedBy
    ? { ...action, approvedBy: { ...action.approvedBy, email: null } }
    : action;
}

export function shownTo<T extends Action>(request: Pick<RequestWithActor, 'actor'>, action: T): T {
  if (request.actor?.role === 'admin' || !request.actor) return action;
  return withoutEmail(action);
}

@Controller('actions')
@UseGuards(LicenseGuard)
@RequiresFeature(Feature.ANOMALY_DETECTION)
export class ActionsController {
  constructor(
    private readonly actions: ActionsService,
    @Inject(OPERATOR_DRIFT) private readonly operatorDrift: OperatorDriftService,
    @Optional() @Inject(WORKSPACE_CONFIG) private readonly workspace?: WorkspaceConfig,
  ) {}

  private requestOf(request: HttpRequest): ActionRequest {
    return {
      actor: actionActor(request, this.workspace),
      ip: request.ip ?? '',
      recorded: () => markActivityRecorded(request),
    };
  }

  // The global mutation guard is not registered in cloud mode, so the role is checked here
  // too. An install without sign-in has no actor and keeps its anonymous workflow.
  private requireAdmin(request: HttpRequest): void {
    const actor = request.actor ?? null;
    if (actor !== null && actor.role !== 'admin') throw new ForbiddenException(READ_ONLY_MESSAGE);
  }

  private async recording<T>(
    request: HttpRequest,
    input: { action: string; connectionId: string; targetType: string; targetId: string },
    run: () => Promise<T>,
  ): Promise<T> {
    try {
      this.requireAdmin(request);
      return await run();
    } catch (error) {
      if (!activityRecorded(request)) {
        this.actions.record(this.requestOf(request), {
          ...input,
          connectionId: this.actions.seedOf(input.connectionId),
          statusCode: error instanceof HttpException ? error.getStatus() : 500,
        });
      }
      throw error;
    }
  }

  @Get('kinds')
  @ApiOperation({ summary: 'Each kind of action with its mode and support on this connection' })
  @ApiHeader({ name: CONNECTION_ID_HEADER, required: true, description: 'Connection ID' })
  async kinds(
    @ConnectionId({ required: true }) connectionId: string,
    @Req() request: HttpRequest,
  ): Promise<ActionKindStatus[]> {
    const kinds = await this.actions.kinds(connectionId);
    return kinds.map((status) => kindShownTo(request, status));
  }

  @Get('operator-drift')
  @ApiOperation({ summary: 'Config drift the Kubernetes operator reports on its Valkey resource' })
  @ApiHeader({ name: CONNECTION_ID_HEADER, required: true, description: 'Connection ID' })
  operatorDriftView(
    @ConnectionId({ required: true }) connectionId: string,
  ): Promise<OperatorDriftView> {
    return this.operatorDrift.view(this.actions.seedOf(connectionId));
  }

  @Put('kinds/:kind/mode')
  @ApiOperation({ summary: 'Set the mode of one kind of action' })
  @ApiHeader({ name: CONNECTION_ID_HEADER, required: true, description: 'Connection ID' })
  async setMode(
    @ConnectionId({ required: true }) connectionId: string,
    @Param('kind') kind: string,
    @Body() body: unknown,
    @Req() request: HttpRequest,
  ): Promise<ActionKindStatus> {
    const target = {
      action: 'action.mode',
      connectionId,
      targetType: 'action_kind',
      targetId: kind,
    };
    return this.recording(request, target, async () => {
      const result = await this.actions.setMode(
        connectionId,
        parseKind(kind),
        parseMode(body),
        this.requestOf(request),
        parseConfirmName(body),
        parseConfirmAddress(body),
      );
      if ('status' in result) throw actionRefusal(result);
      return result;
    });
  }

  @Get('inbox')
  @ApiOperation({ summary: 'Changes waiting for a decision, or decided ones, from every pipeline' })
  @ApiHeader({ name: CONNECTION_ID_HEADER, required: true, description: 'Connection ID' })
  async inbox(
    @ConnectionId({ required: true }) connectionId: string,
    @Query() query: Record<string, unknown>,
    @Req() request: HttpRequest,
  ): Promise<InboxPage> {
    const parsed = parseInboxQuery(query);
    try {
      const page = await this.actions.inbox(connectionId, parsed);
      return {
        ...page,
        items: page.items.map(
          (item): InboxItem =>
            item.action ? { ...item, action: shownTo(request, item.action) } : item,
        ),
      };
    } catch (err) {
      if (err instanceof InboxCursorInvalid) throw new BadRequestException(err.message);
      throw err;
    }
  }

  @Get('ignores')
  @ApiOperation({ summary: 'What BetterDB no longer proposes on this cluster' })
  @ApiHeader({ name: CONNECTION_ID_HEADER, required: true, description: 'Connection ID' })
  ignores(@ConnectionId({ required: true }) connectionId: string): Promise<ActionIgnoreView[]> {
    return this.actions.ignores(connectionId);
  }

  @Delete('ignores/:kind/:key')
  @ApiOperation({ summary: 'Let BetterDB propose this again' })
  @ApiHeader({ name: CONNECTION_ID_HEADER, required: true, description: 'Connection ID' })
  async removeIgnore(
    @ConnectionId({ required: true }) connectionId: string,
    @Param('kind') kind: string,
    @Param('key') key: string,
    @Req() request: HttpRequest,
  ): Promise<{ removed: true }> {
    const target = {
      action: 'action.ignore.remove',
      connectionId,
      targetType: 'action_ignore',
      targetId: `${kind}:${key}`,
    };
    return this.recording(request, target, async () => {
      const removed = await this.actions.removeIgnore(
        connectionId,
        parseKind(kind),
        key,
        this.requestOf(request),
      );
      if (!removed) throw new NotFoundException(`${key} is not switched off on this cluster`);
      return { removed: true };
    });
  }

  @Get(':id')
  @ApiOperation({ summary: 'One action, with a fresh gate while it is open' })
  @ApiHeader({ name: CONNECTION_ID_HEADER, required: true, description: 'Connection ID' })
  async view(
    @ConnectionId({ required: true }) connectionId: string,
    @Param('id') id: string,
    @Req() request: HttpRequest,
  ): Promise<ActionView> {
    const view = await this.actions.view(connectionId, id);
    if (!view) throw new NotFoundException(`No action ${id} on this connection`);
    return shownTo(request, view);
  }

  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Approve a proposed action; the runner starts it within seconds' })
  @ApiHeader({ name: CONNECTION_ID_HEADER, required: true, description: 'Connection ID' })
  async approve(
    @ConnectionId({ required: true }) connectionId: string,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: HttpRequest,
  ): Promise<Action> {
    const target = { action: 'action.approve', connectionId, targetType: 'action', targetId: id };
    return this.recording(request, target, async () => {
      const options = parseApprove(body);
      const result = await this.actions.approve(connectionId, id, options, this.requestOf(request));
      if (result.status !== 'approved') throw actionRefusal(result, id);
      return result.action;
    });
  }

  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reject a proposed action' })
  @ApiHeader({ name: CONNECTION_ID_HEADER, required: true, description: 'Connection ID' })
  async reject(
    @ConnectionId({ required: true }) connectionId: string,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: HttpRequest,
  ): Promise<Action> {
    const target = { action: 'action.reject', connectionId, targetType: 'action', targetId: id };
    return this.recording(request, target, async () => {
      const { reason, ignore } = parseReject(body);
      const result = await this.actions.reject(
        connectionId,
        id,
        reason,
        this.requestOf(request),
        ignore === undefined ? {} : { ignore },
      );
      if (result.status !== 'rejected') throw actionRefusal(result, id);
      return result.action;
    });
  }

  @Post(':id/ignore')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Stop proposing what this action fixed on this cluster' })
  @ApiHeader({ name: CONNECTION_ID_HEADER, required: true, description: 'Connection ID' })
  async ignore(
    @ConnectionId({ required: true }) connectionId: string,
    @Param('id') id: string,
    @Req() request: HttpRequest,
  ): Promise<ActionIgnoreView> {
    const target = {
      action: 'action.ignore.add',
      connectionId,
      targetType: 'action',
      targetId: id,
    };
    return this.recording(request, target, async () => {
      const result = await this.actions.ignore(connectionId, id, this.requestOf(request));
      if (result.status !== 'ignored') throw actionRefusal(result, id);
      return result.ignore;
    });
  }

  @Post(':id/revert')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Undo a finished action by proposing and approving its revert' })
  @ApiHeader({ name: CONNECTION_ID_HEADER, required: true, description: 'Connection ID' })
  async revert(
    @ConnectionId({ required: true }) connectionId: string,
    @Param('id') id: string,
    @Req() request: HttpRequest,
  ): Promise<{ original: Action; revert: Action }> {
    const target = { action: 'action.revert', connectionId, targetType: 'action', targetId: id };
    return this.recording(request, target, async () => {
      const result = await this.actions.revert(connectionId, id, this.requestOf(request));
      if (result.status !== 'reverting') throw actionRefusal(result, id);
      return { original: result.original, revert: result.revert };
    });
  }
}
