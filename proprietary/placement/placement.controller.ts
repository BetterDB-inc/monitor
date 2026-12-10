import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Logger,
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
  PLACEMENT_MODES,
  PLACEMENT_OPEN_STATES,
  PLACEMENT_TERMINAL_STATES,
  type PlacementAction,
  type PlacementActionListParams,
  type PlacementActionPage,
  type PlacementActionState,
  type PlacementMode,
  type PlacementPolicySaved,
  type PlacementStatus,
  type PlacementStep,
} from '@betterdb/shared';
import { LicenseGuard, RequiresFeature, Feature } from '@proprietary/licenses';
import { AgentTokenGuard } from '@app/common/guards/agent-token.guard';
import { ConnectionId, CONNECTION_ID_HEADER } from '@app/common/decorators';
import { ConnectionRegistry } from '@app/connections/connection-registry.service';
import { ValidateInstanceIdPipe, mapMcpError } from '@app/mcp/mcp-helpers';
import { WORKSPACE_CONFIG, type WorkspaceConfig } from '@app/auth/workspace-config';
import type { RequestWithActor } from '@app/auth/guards/actor.guard';
import { activityRecorded, markActivityRecorded } from '@app/activity/activity-actions';
import { PlacementCursorInvalid } from '@app/storage/adapters/placement-action-rows';
import {
  parseConfirmedMoves,
  type RebalanceRunView,
} from '../anomaly-detection/slot-rebalance-run';
import type {
  PlacementActionCancelResult,
  PlacementApproveResult,
  PlacementRejectResult,
  PlacementRollbackResult,
} from './placement-runner';
import { placementActor } from './placement-actor';
import { placementRefusal } from './placement-http';
import {
  PlacementModeError,
  PlacementPolicyConflictError,
  PlacementPolicyError,
  PlacementService,
  type PlacementFailure,
  type PlacementRequest,
} from './placement.service';

const ACTION_STATES: readonly PlacementActionState[] = [
  ...PLACEMENT_OPEN_STATES,
  ...PLACEMENT_TERMINAL_STATES,
];

type ActionRequest = Pick<RequestWithActor, 'actor' | 'ip'>;

type PlacementActionRead = { action: PlacementAction; steps: PlacementStep[] };

function wholeNumber(value: unknown, name: string, min: number): number | undefined {
  if (value === undefined || value === '') return undefined;
  const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    throw new BadRequestException(`${name} must be a whole number from ${min}`);
  }
  return parsed;
}

function parseActionQuery(query: Record<string, unknown> | undefined): PlacementActionListParams {
  const { state, from, to, cursor, limit } = query ?? {};
  const params: PlacementActionListParams = {};
  if (state !== undefined && typeof state !== 'string') {
    throw new BadRequestException('state must be given once, as a comma-separated list');
  }
  if (cursor !== undefined && typeof cursor !== 'string') {
    throw new BadRequestException('cursor must be given once');
  }
  if (typeof state === 'string' && state !== '') {
    const states = state.split(',');
    const unknown = states.find((each) => !ACTION_STATES.includes(each as PlacementActionState));
    if (unknown !== undefined) {
      throw new BadRequestException(`state must be among: ${ACTION_STATES.join(', ')}`);
    }
    params.states = states as PlacementActionState[];
  }
  const fromMs = wholeNumber(from, 'from', 0);
  const toMs = wholeNumber(to, 'to', 0);
  const pageSize = wholeNumber(limit, 'limit', 1);
  if (fromMs !== undefined) params.from = fromMs;
  if (toMs !== undefined) params.to = toMs;
  if (typeof cursor === 'string' && cursor !== '') params.cursor = cursor;
  if (pageSize !== undefined) params.limit = pageSize;
  return params;
}

function withoutEmail(action: PlacementAction): PlacementAction {
  return action.approvedBy
    ? { ...action, approvedBy: { ...action.approvedBy, email: null } }
    : action;
}

function shownTo<T extends PlacementAction | PlacementActionRead>(
  request: Pick<RequestWithActor, 'actor'>,
  value: T,
): T {
  if (request.actor?.role === 'admin') return value;
  if ('steps' in value) return { ...value, action: withoutEmail(value.action) };
  return withoutEmail(value) as T;
}

function requestOf(
  request: ActionRequest,
  workspace: Pick<WorkspaceConfig, 'enabled'> | undefined,
  source: PlacementRequest['source'],
): PlacementRequest {
  return {
    actor: placementActor(request, workspace),
    ip: request.ip ?? '',
    source,
    recorded: () => markActivityRecorded(request),
  };
}

function movesOf(body: unknown) {
  const confirmed = parseConfirmedMoves(body);
  if (!confirmed) {
    throw new BadRequestException('moves must list each target shard with its slot ranges');
  }
  return confirmed;
}

async function recordingFailure<T>(
  placement: PlacementService,
  request: ActionRequest,
  placementRequest: PlacementRequest,
  failure: Omit<PlacementFailure, 'statusCode'>,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!activityRecorded(request)) {
      placement.recordFailure(placementRequest, {
        ...failure,
        statusCode: error instanceof HttpException ? error.getStatus() : 500,
      });
    }
    throw error;
  }
}

const actionFailure = (
  action:
    | 'placement.action.approve'
    | 'placement.action.reject'
    | 'placement.action.cancel'
    | 'placement.action.rollback',
  connectionId: string,
  actionId: string,
): Omit<PlacementFailure, 'statusCode'> => ({
  action,
  connectionId,
  targetType: 'placement_action',
  targetId: actionId,
});

const connectionFailure = (
  action: 'placement.paused' | 'placement.resumed',
  connectionId: string,
): Omit<PlacementFailure, 'statusCode'> => ({
  action,
  connectionId,
  targetType: 'connection',
  targetId: connectionId,
});

const missingText = (actionId: string) => `No placement action ${actionId} on this cluster`;

function missing(actionId: string): NotFoundException {
  return new NotFoundException(missingText(actionId));
}

function approved(actionId: string, result: PlacementApproveResult): RebalanceRunView {
  if (result.status === 'started') return result.run;
  throw placementRefusal(result, { missing: missingText(actionId), proposal: true });
}

function rejected(actionId: string, result: PlacementRejectResult): PlacementAction {
  if (result.status === 'rejected') return result.action;
  throw placementRefusal(result, { missing: missingText(actionId) });
}

function cancelled(actionId: string, result: PlacementActionCancelResult): RebalanceRunView {
  if (result.status === 'cancelling') return result.run;
  throw placementRefusal(result, { missing: missingText(actionId) });
}

function rolledBack(actionId: string, result: PlacementRollbackResult): RebalanceRunView {
  if (result.status === 'started') return result.run;
  throw placementRefusal(result, { missing: missingText(actionId) });
}

async function listed(
  read: () => Promise<PlacementActionPage>,
  request: Pick<RequestWithActor, 'actor'>,
): Promise<PlacementActionPage> {
  try {
    const page = await read();
    return { ...page, items: page.items.map((action) => shownTo(request, action)) };
  } catch (err) {
    if (err instanceof PlacementCursorInvalid) throw new BadRequestException(err.message);
    throw err;
  }
}

function parseMode(body: unknown): PlacementMode | null {
  if (typeof body !== 'object' || body === null) return null;
  const mode = (body as { mode?: unknown }).mode;
  return PLACEMENT_MODES.includes(mode as PlacementMode) ? (mode as PlacementMode) : null;
}

function confirmNameOf(body: unknown): string | undefined {
  const name = (body as { confirmName?: unknown }).confirmName;
  return typeof name === 'string' ? name : undefined;
}

function statusShownTo<T extends PlacementStatus>(
  request: Pick<RequestWithActor, 'actor'> | undefined,
  status: T,
): T {
  if (!status.autoOptIn || request?.actor?.role === 'admin') return status;
  return { ...status, autoOptIn: { ...status.autoOptIn, email: null } };
}

function autoEntitlementError(currentTier: string): HttpException {
  return new HttpException(
    {
      statusCode: HttpStatus.PAYMENT_REQUIRED,
      message: 'This feature requires an Enterprise license',
      feature: Feature.PLACEMENT_AUTO,
      currentTier,
      requiredTier: 'Enterprise',
      upgradeUrl: 'https://betterdb.com/pricing',
    },
    HttpStatus.PAYMENT_REQUIRED,
  );
}

const MAX_POLICY_VERSION = 2_147_483_647;

function parsePolicyBody(body: unknown): { policy: unknown; version: number } | null {
  if (typeof body !== 'object' || body === null) return null;
  const { policy, version } = body as { policy?: unknown; version?: unknown };
  if (policy === undefined) return null;
  if (
    typeof version !== 'number' ||
    !Number.isInteger(version) ||
    version < 0 ||
    version > MAX_POLICY_VERSION
  ) {
    return null;
  }
  return { policy, version };
}

@Controller('anomaly')
export class PlacementController {
  constructor(
    private readonly placement: PlacementService,
    @Optional() @Inject(WORKSPACE_CONFIG) private readonly workspace?: WorkspaceConfig,
  ) {}

  @Get('placement')
  @UseGuards(LicenseGuard)
  @RequiresFeature(Feature.ANOMALY_DETECTION)
  @ApiOperation({ summary: 'Placement mode, support verdict and per-shard balance of a cluster' })
  @ApiHeader({ name: CONNECTION_ID_HEADER, required: true, description: 'Connection ID of the cluster' })
  async getStatus(
    @ConnectionId({ required: true }) connectionId: string,
    @Req() request?: Pick<RequestWithActor, 'actor'>,
  ): Promise<PlacementStatus> {
    return statusShownTo(request, await this.placement.getStatus(connectionId));
  }

  @Put('placement/policy')
  @UseGuards(LicenseGuard)
  @RequiresFeature(Feature.ANOMALY_DETECTION)
  @ApiOperation({ summary: 'Save the placement policy of a cluster at the version it was read' })
  @ApiHeader({
    name: CONNECTION_ID_HEADER,
    required: true,
    description: 'Connection ID of the cluster',
  })
  async setPolicy(
    @ConnectionId({ required: true }) connectionId: string,
    @Body() body: unknown,
    @Req() request?: ActionRequest,
  ): Promise<PlacementPolicySaved> {
    const parsed = parsePolicyBody(body);
    if (!parsed) {
      throw new BadRequestException(
        'policy and a whole version number from 0 to 2147483647 are required',
      );
    }
    try {
      return statusShownTo(
        request,
        await this.placement.setSettings(connectionId, parsed.policy, parsed.version),
      );
    } catch (err) {
      if (err instanceof PlacementPolicyError) {
        throw new BadRequestException({ message: err.message, errors: err.errors });
      }
      if (err instanceof PlacementPolicyConflictError) {
        throw new ConflictException({ message: err.message, reason: 'version_conflict' });
      }
      throw err;
    }
  }

  @Put('placement/mode')
  @UseGuards(LicenseGuard)
  @RequiresFeature(Feature.ANOMALY_DETECTION)
  @ApiOperation({
    summary: 'Set the placement mode of a cluster; Auto needs confirmName, the connection name',
  })
  @ApiHeader({ name: CONNECTION_ID_HEADER, required: true, description: 'Connection ID of the cluster' })
  async setMode(
    @ConnectionId({ required: true }) connectionId: string,
    @Body() body: unknown,
    @Req() request?: ActionRequest,
  ): Promise<PlacementStatus> {
    const mode = parseMode(body);
    if (!mode) {
      throw new BadRequestException(`mode must be one of: ${PLACEMENT_MODES.join(', ')}`);
    }
    try {
      return statusShownTo(
        request,
        await this.placement.setMode(
          connectionId,
          mode,
          request ? placementActor(request, this.workspace) : undefined,
          confirmNameOf(body),
        ),
      );
    } catch (err) {
      if (err instanceof PlacementModeError && err.blockedBy === 'tier') {
        throw autoEntitlementError(this.placement.licenseTier());
      }
      if (err instanceof PlacementModeError) {
        throw new BadRequestException({ message: err.message, blockedBy: err.blockedBy });
      }
      if (err instanceof PlacementPolicyConflictError) {
        throw new ConflictException({ message: err.message, reason: 'version_conflict' });
      }
      throw err;
    }
  }

  @Get('placement/actions')
  @UseGuards(LicenseGuard)
  @RequiresFeature(Feature.ANOMALY_DETECTION)
  @ApiOperation({ summary: 'Placement actions of a cluster, newest first' })
  @ApiHeader({
    name: CONNECTION_ID_HEADER,
    required: true,
    description: 'Connection ID of the cluster',
  })
  async listActions(
    @ConnectionId({ required: true }) connectionId: string,
    @Query() query: Record<string, unknown>,
    @Req() request: ActionRequest,
  ): Promise<PlacementActionPage> {
    const params = parseActionQuery(query);
    return listed(() => this.placement.listActions(connectionId, params), request);
  }

  @Get('placement/actions/:id')
  @UseGuards(LicenseGuard)
  @RequiresFeature(Feature.ANOMALY_DETECTION)
  @ApiOperation({ summary: 'One placement action of a cluster with its steps' })
  @ApiHeader({
    name: CONNECTION_ID_HEADER,
    required: true,
    description: 'Connection ID of the cluster',
  })
  async getAction(
    @ConnectionId({ required: true }) connectionId: string,
    @Param('id') actionId: string,
    @Req() request: ActionRequest,
  ): Promise<PlacementActionRead> {
    const read = await this.placement.getAction(connectionId, actionId);
    if (!read) throw missing(actionId);
    return shownTo(request, read);
  }

  @Post('placement/actions/:id/approve')
  @HttpCode(HttpStatus.OK)
  @UseGuards(LicenseGuard)
  @RequiresFeature(Feature.ANOMALY_DETECTION)
  @ApiOperation({ summary: 'Approve a proposed slot move with the moves it showed, and start it' })
  @ApiHeader({
    name: CONNECTION_ID_HEADER,
    required: true,
    description: 'Connection ID of the cluster',
  })
  async approve(
    @ConnectionId({ required: true }) connectionId: string,
    @Param('id') actionId: string,
    @Body() body: unknown,
    @Req() request: ActionRequest,
  ): Promise<RebalanceRunView> {
    const placementRequest = requestOf(request, this.workspace, 'ui');
    return recordingFailure(
      this.placement,
      request,
      placementRequest,
      actionFailure('placement.action.approve', connectionId, actionId),
      async () =>
        approved(
          actionId,
          await this.placement.approveAction(
            connectionId,
            actionId,
            movesOf(body),
            placementRequest,
          ),
        ),
    );
  }

  @Post('placement/actions/:id/reject')
  @HttpCode(HttpStatus.OK)
  @UseGuards(LicenseGuard)
  @RequiresFeature(Feature.ANOMALY_DETECTION)
  @ApiOperation({ summary: 'Reject a proposed slot move' })
  @ApiHeader({
    name: CONNECTION_ID_HEADER,
    required: true,
    description: 'Connection ID of the cluster',
  })
  async reject(
    @ConnectionId({ required: true }) connectionId: string,
    @Param('id') actionId: string,
    @Req() request: ActionRequest,
  ): Promise<PlacementAction> {
    const placementRequest = requestOf(request, this.workspace, 'ui');
    return recordingFailure(
      this.placement,
      request,
      placementRequest,
      actionFailure('placement.action.reject', connectionId, actionId),
      async () =>
        rejected(
          actionId,
          await this.placement.rejectAction(connectionId, actionId, placementRequest),
        ),
    );
  }

  @Post('placement/actions/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @UseGuards(LicenseGuard)
  @RequiresFeature(Feature.ANOMALY_DETECTION)
  @ApiOperation({ summary: 'Cancel the slot migrations of a running placement action' })
  @ApiHeader({
    name: CONNECTION_ID_HEADER,
    required: true,
    description: 'Connection ID of the cluster',
  })
  async cancel(
    @ConnectionId({ required: true }) connectionId: string,
    @Param('id') actionId: string,
    @Req() request: ActionRequest,
  ): Promise<RebalanceRunView> {
    const placementRequest = requestOf(request, this.workspace, 'ui');
    return recordingFailure(
      this.placement,
      request,
      placementRequest,
      actionFailure('placement.action.cancel', connectionId, actionId),
      async () =>
        cancelled(
          actionId,
          await this.placement.cancelAction(connectionId, actionId, placementRequest),
        ),
    );
  }

  @Get('placement/actions/:id/rollback')
  @UseGuards(LicenseGuard)
  @RequiresFeature(Feature.ANOMALY_DETECTION)
  @ApiOperation({
    summary: 'The slot moves a rollback of a finished move would make now, without starting it',
  })
  @ApiHeader({
    name: CONNECTION_ID_HEADER,
    required: true,
    description: 'Connection ID of the cluster',
  })
  async previewRollback(
    @ConnectionId({ required: true }) connectionId: string,
    @Param('id') actionId: string,
  ): Promise<{ plan: unknown }> {
    const result = await this.placement.previewRollback(connectionId, actionId);
    if (result.status === 'ready') return { plan: result.plan };
    throw placementRefusal(result, { missing: missingText(actionId) });
  }

  @Post('placement/actions/:id/rollback')
  @HttpCode(HttpStatus.OK)
  @UseGuards(LicenseGuard)
  @RequiresFeature(Feature.ANOMALY_DETECTION)
  @ApiOperation({
    summary: 'Move the ranges of a finished slot move back to its source, within 24 hours',
  })
  @ApiHeader({
    name: CONNECTION_ID_HEADER,
    required: true,
    description: 'Connection ID of the cluster',
  })
  async rollback(
    @ConnectionId({ required: true }) connectionId: string,
    @Param('id') actionId: string,
    @Req() request: ActionRequest,
  ): Promise<RebalanceRunView> {
    const placementRequest = requestOf(request, this.workspace, 'ui');
    return recordingFailure(
      this.placement,
      request,
      placementRequest,
      actionFailure('placement.action.rollback', connectionId, actionId),
      async () =>
        rolledBack(
          actionId,
          await this.placement.rollbackAction(connectionId, actionId, placementRequest),
        ),
    );
  }

  @Post('placement/pause')
  @HttpCode(HttpStatus.OK)
  @UseGuards(LicenseGuard)
  @RequiresFeature(Feature.ANOMALY_DETECTION)
  @ApiOperation({ summary: 'Pause slot moves on a cluster until they are resumed' })
  @ApiHeader({
    name: CONNECTION_ID_HEADER,
    required: true,
    description: 'Connection ID of the cluster',
  })
  pause(
    @ConnectionId({ required: true }) connectionId: string,
    @Req() request: ActionRequest,
  ): Promise<PlacementStatus> {
    const placementRequest = requestOf(request, this.workspace, 'ui');
    return recordingFailure(
      this.placement,
      request,
      placementRequest,
      connectionFailure('placement.paused', connectionId),
      () => this.placement.pause(connectionId, placementRequest),
    ).then((status) => statusShownTo(request, status));
  }

  @Post('placement/resume')
  @HttpCode(HttpStatus.OK)
  @UseGuards(LicenseGuard)
  @RequiresFeature(Feature.ANOMALY_DETECTION)
  @ApiOperation({ summary: 'Resume slot moves on a paused cluster' })
  @ApiHeader({
    name: CONNECTION_ID_HEADER,
    required: true,
    description: 'Connection ID of the cluster',
  })
  resume(
    @ConnectionId({ required: true }) connectionId: string,
    @Req() request: ActionRequest,
  ): Promise<PlacementStatus> {
    const placementRequest = requestOf(request, this.workspace, 'ui');
    return recordingFailure(
      this.placement,
      request,
      placementRequest,
      connectionFailure('placement.resumed', connectionId),
      () => this.placement.resume(connectionId, placementRequest),
    ).then((status) => statusShownTo(request, status));
  }
}

@Controller('mcp')
@UseGuards(AgentTokenGuard, LicenseGuard)
@RequiresFeature(Feature.ANOMALY_DETECTION)
export class McpPlacementController {
  private readonly logger = new Logger(McpPlacementController.name);

  constructor(
    private readonly placement: PlacementService,
    private readonly registry: ConnectionRegistry,
    @Optional() @Inject(WORKSPACE_CONFIG) private readonly workspace?: WorkspaceConfig,
  ) {}

  @Get('instance/:id/placement')
  async getStatus(
    @Param('id', ValidateInstanceIdPipe) id: string,
    @Req() request?: ActionRequest,
  ): Promise<PlacementStatus> {
    try {
      this.registry.get(id);
      return statusShownTo(request, await this.placement.getStatus(id));
    } catch (error) {
      throw mapMcpError(this.logger, error, 'Failed to get placement status');
    }
  }

  @Get('instance/:id/placement/actions')
  async listActions(
    @Param('id', ValidateInstanceIdPipe) id: string,
    @Query() query: Record<string, unknown>,
    @Req() request: ActionRequest,
  ): Promise<PlacementActionPage> {
    const params = parseActionQuery(query);
    try {
      this.registry.get(id);
      return await listed(() => this.placement.listActions(id, params), request);
    } catch (error) {
      throw mapMcpError(this.logger, error, 'Failed to list placement actions');
    }
  }

  @Get('instance/:id/placement/actions/:actionId')
  async getAction(
    @Param('id', ValidateInstanceIdPipe) id: string,
    @Param('actionId') actionId: string,
    @Req() request: ActionRequest,
  ): Promise<PlacementActionRead> {
    try {
      this.registry.get(id);
      const read = await this.placement.getAction(id, actionId);
      if (!read) throw missing(actionId);
      return shownTo(request, read);
    } catch (error) {
      throw mapMcpError(this.logger, error, 'Failed to read the placement action');
    }
  }

  @Post('instance/:id/placement/actions/:actionId/approve')
  @HttpCode(HttpStatus.OK)
  async approve(
    @Param('id', ValidateInstanceIdPipe) id: string,
    @Param('actionId') actionId: string,
    @Body() body: unknown,
    @Req() request: ActionRequest,
  ): Promise<RebalanceRunView> {
    const placementRequest = requestOf(request, this.workspace, 'mcp');
    return recordingFailure(
      this.placement,
      request,
      placementRequest,
      actionFailure('placement.action.approve', id, actionId),
      async () => {
        const confirmed = movesOf(body);
        try {
          this.registry.get(id);
          return approved(
            actionId,
            await this.placement.approveAction(id, actionId, confirmed, placementRequest),
          );
        } catch (error) {
          throw mapMcpError(this.logger, error, 'Failed to approve the placement action');
        }
      },
    );
  }

  @Post('instance/:id/placement/actions/:actionId/reject')
  @HttpCode(HttpStatus.OK)
  async reject(
    @Param('id', ValidateInstanceIdPipe) id: string,
    @Param('actionId') actionId: string,
    @Req() request: ActionRequest,
  ): Promise<PlacementAction> {
    const placementRequest = requestOf(request, this.workspace, 'mcp');
    return recordingFailure(
      this.placement,
      request,
      placementRequest,
      actionFailure('placement.action.reject', id, actionId),
      async () => {
        try {
          this.registry.get(id);
          return rejected(
            actionId,
            await this.placement.rejectAction(id, actionId, placementRequest),
          );
        } catch (error) {
          throw mapMcpError(this.logger, error, 'Failed to reject the placement action');
        }
      },
    );
  }

  @Post('instance/:id/placement/actions/:actionId/cancel')
  @HttpCode(HttpStatus.OK)
  async cancel(
    @Param('id', ValidateInstanceIdPipe) id: string,
    @Param('actionId') actionId: string,
    @Req() request: ActionRequest,
  ): Promise<RebalanceRunView> {
    const placementRequest = requestOf(request, this.workspace, 'mcp');
    return recordingFailure(
      this.placement,
      request,
      placementRequest,
      actionFailure('placement.action.cancel', id, actionId),
      async () => {
        try {
          this.registry.get(id);
          return cancelled(
            actionId,
            await this.placement.cancelAction(id, actionId, placementRequest),
          );
        } catch (error) {
          throw mapMcpError(this.logger, error, 'Failed to cancel the placement action');
        }
      },
    );
  }

  @Post('instance/:id/placement/actions/:actionId/rollback')
  @HttpCode(HttpStatus.OK)
  async rollback(
    @Param('id', ValidateInstanceIdPipe) id: string,
    @Param('actionId') actionId: string,
    @Req() request: ActionRequest,
  ): Promise<RebalanceRunView> {
    const placementRequest = requestOf(request, this.workspace, 'mcp');
    return recordingFailure(
      this.placement,
      request,
      placementRequest,
      actionFailure('placement.action.rollback', id, actionId),
      async () => {
        try {
          this.registry.get(id);
          return rolledBack(
            actionId,
            await this.placement.rollbackAction(id, actionId, placementRequest),
          );
        } catch (error) {
          throw mapMcpError(this.logger, error, 'Failed to roll back the placement action');
        }
      },
    );
  }
}
