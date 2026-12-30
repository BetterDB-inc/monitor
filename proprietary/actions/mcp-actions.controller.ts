import {
  BadRequestException,
  Controller,
  Get,
  Logger,
  NotFoundException,
  Param,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Action, ActionKindStatus, ActionView, InboxPage } from '@betterdb/shared';
import { LicenseGuard, RequiresFeature, Feature } from '@proprietary/licenses';
import { AgentTokenGuard } from '@app/common/guards/agent-token.guard';
import { ConnectionRegistry } from '@app/connections/connection-registry.service';
import { ValidateInstanceIdPipe, mapMcpError } from '@app/mcp/mcp-helpers';
import type { RequestWithActor } from '@app/auth/guards/actor.guard';
import { parseInboxQuery, withoutEmail } from './actions.controller';
import { ActionsService } from './actions.service';
import { InboxCursorInvalid } from './inbox-sources';

type McpRequest = Pick<RequestWithActor, 'actor'>;

// Stricter than the web routes: an agent token can arrive without an actor (always so in cloud
// mode), and only a known admin sees emails.
function isAdmin(request: McpRequest): boolean {
  return request.actor?.role === 'admin';
}

function actionShownTo<T extends Action>(request: McpRequest, action: T): T {
  return isAdmin(request) ? action : withoutEmail(action);
}

function kindShownTo(request: McpRequest, status: ActionKindStatus): ActionKindStatus {
  if (!status.autoOptIn || isAdmin(request)) return status;
  return { ...status, autoOptIn: { ...status.autoOptIn, email: null } };
}

@Controller('mcp')
@UseGuards(AgentTokenGuard, LicenseGuard)
@RequiresFeature(Feature.ANOMALY_DETECTION)
export class McpActionsController {
  private readonly logger = new Logger(McpActionsController.name);

  constructor(
    private readonly actions: ActionsService,
    private readonly registry: ConnectionRegistry,
  ) {}

  @Get('instance/:id/actions/inbox')
  async inbox(
    @Param('id', ValidateInstanceIdPipe) id: string,
    @Query() query: Record<string, unknown>,
    @Req() request: McpRequest,
  ): Promise<InboxPage> {
    const parsed = parseInboxQuery(query);
    try {
      this.registry.get(id);
      const page = await this.actions.inbox(id, parsed);
      return {
        ...page,
        items: page.items.map((item) =>
          item.action ? { ...item, action: actionShownTo(request, item.action) } : item,
        ),
      };
    } catch (error) {
      if (error instanceof InboxCursorInvalid) throw new BadRequestException(error.message);
      throw mapMcpError(this.logger, error, 'Failed to read the actions inbox');
    }
  }

  @Get('instance/:id/actions/kinds')
  async kinds(
    @Param('id', ValidateInstanceIdPipe) id: string,
    @Req() request: McpRequest,
  ): Promise<ActionKindStatus[]> {
    try {
      this.registry.get(id);
      return (await this.actions.kinds(id)).map((status) => kindShownTo(request, status));
    } catch (error) {
      throw mapMcpError(this.logger, error, 'Failed to read the kinds of action');
    }
  }

  @Get('instance/:id/actions/:actionId')
  async view(
    @Param('id', ValidateInstanceIdPipe) id: string,
    @Param('actionId') actionId: string,
    @Req() request: McpRequest,
  ): Promise<ActionView> {
    try {
      this.registry.get(id);
      const view = await this.actions.view(id, actionId);
      if (!view) throw new NotFoundException(`No action ${actionId} on this instance`);
      return actionShownTo(request, view);
    } catch (error) {
      throw mapMcpError(this.logger, error, 'Failed to read the action');
    }
  }
}
