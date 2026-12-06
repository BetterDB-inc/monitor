import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  NotFoundException,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  SCALE_SNOOZE_DAYS,
  SCALE_SNOOZE_NOTE_MAX,
  type ScaleRecommendation,
  type ScaleRecommendationRead,
  type ScaleRecommendationSettings,
  type ScaleSnoozeDays,
} from '@betterdb/shared';
import { LicenseGuard, RequiresFeature, Feature } from '@proprietary/licenses';
import { ConnectionId, CONNECTION_ID_HEADER } from '@app/common/decorators';
import type { RequestWithActor } from '@app/auth/guards/actor.guard';
import { READ_ONLY_MESSAGE } from '@app/auth/guards/mutation.guard';
import {
  ScaleRecommendationConflict,
  ScaleRecommendationNotOpen,
  ScaleRecommendationService,
  ScaleSettingsError,
} from './scale-recommendation.service';

type HttpRequest = Pick<RequestWithActor, 'actor'>;

function parseSnooze(body: unknown): { days: ScaleSnoozeDays; note: string | null } {
  const { days, note } = (typeof body === 'object' && body !== null ? body : {}) as {
    days?: unknown;
    note?: unknown;
  };
  if (!SCALE_SNOOZE_DAYS.includes(days as ScaleSnoozeDays)) {
    throw new BadRequestException(`days must be one of: ${SCALE_SNOOZE_DAYS.join(', ')}`);
  }
  if (note !== undefined && note !== null && typeof note !== 'string') {
    throw new BadRequestException('note must be a string');
  }
  const trimmed = typeof note === 'string' ? note.trim() : '';
  if (trimmed.length > SCALE_SNOOZE_NOTE_MAX) {
    throw new BadRequestException(`note must be at most ${SCALE_SNOOZE_NOTE_MAX} characters`);
  }
  return { days: days as ScaleSnoozeDays, note: trimmed === '' ? null : trimmed };
}

// Who snoozed a recommendation is shown to admins only, as placement shows approvers.
function shownTo(
  request: HttpRequest | undefined,
  record: ScaleRecommendation,
): ScaleRecommendation {
  if (!record.snooze?.by || !request?.actor || request.actor.role === 'admin') return record;
  return { ...record, snooze: { ...record.snooze, by: { ...record.snooze.by, email: null } } };
}

@ApiTags('scale-recommendation')
@Controller('scale-recommendation')
export class ScaleRecommendationController {
  constructor(private readonly service: ScaleRecommendationService) {}

  // The global mutation guard is not registered in cloud mode, so the role is checked here
  // too. An install without sign-in has no actor and keeps its anonymous workflow.
  private requireAdmin(request: HttpRequest | undefined): void {
    const actor = request?.actor ?? null;
    if (actor !== null && actor.role !== 'admin') throw new ForbiddenException(READ_ONLY_MESSAGE);
  }

  @Get()
  @ApiOperation({
    summary:
      'The scaling recommendation of a cluster. Pro gets the evidence; Community the state alone.',
  })
  @ApiHeader({
    name: CONNECTION_ID_HEADER,
    required: true,
    description: 'Connection ID of the cluster',
  })
  async get(
    @ConnectionId({ required: true }) connectionId: string,
    @Req() request?: HttpRequest,
  ): Promise<ScaleRecommendationRead> {
    if (!this.service.licensed()) return this.service.communityView(connectionId);
    const view = await this.service.view(connectionId);
    return {
      ...view,
      recommendation: view.recommendation && shownTo(request, view.recommendation),
      pendingOutcome: view.pendingOutcome && shownTo(request, view.pendingOutcome),
    };
  }

  @Get('history')
  @UseGuards(LicenseGuard)
  @RequiresFeature(Feature.SCALING_RECOMMENDATION)
  @ApiOperation({
    summary: 'Past and open scaling recommendations of a cluster, newest first (Pro)',
  })
  @ApiHeader({
    name: CONNECTION_ID_HEADER,
    required: true,
    description: 'Connection ID of the cluster',
  })
  async history(
    @ConnectionId({ required: true }) connectionId: string,
    @Req() request?: HttpRequest,
  ): Promise<ScaleRecommendation[]> {
    return (await this.service.history(connectionId)).map((record) => shownTo(request, record));
  }

  @Get('settings')
  @UseGuards(LicenseGuard)
  @RequiresFeature(Feature.SCALING_RECOMMENDATION)
  @ApiHeader({
    name: CONNECTION_ID_HEADER,
    required: true,
    description: 'Connection ID of the cluster',
  })
  getSettings(
    @ConnectionId({ required: true }) connectionId: string,
  ): Promise<ScaleRecommendationSettings> {
    return this.service.getSettings(connectionId);
  }

  @Put('settings')
  @UseGuards(LicenseGuard)
  @RequiresFeature(Feature.SCALING_RECOMMENDATION)
  @ApiOperation({ summary: 'Save the scaling recommendation settings of a cluster (Pro, admin)' })
  @ApiHeader({
    name: CONNECTION_ID_HEADER,
    required: true,
    description: 'Connection ID of the cluster',
  })
  async updateSettings(
    @ConnectionId({ required: true }) connectionId: string,
    @Body() body: unknown,
    @Req() request?: HttpRequest,
  ): Promise<ScaleRecommendationSettings> {
    this.requireAdmin(request);
    try {
      return await this.service.updateSettings(connectionId, body);
    } catch (error) {
      if (error instanceof ScaleSettingsError) {
        throw new BadRequestException({ message: error.message, errors: error.errors });
      }
      if (error instanceof ScaleRecommendationConflict) throw new ConflictException(error.message);
      throw error;
    }
  }

  @Post('snooze')
  @UseGuards(LicenseGuard)
  @RequiresFeature(Feature.SCALING_RECOMMENDATION)
  @ApiOperation({ summary: 'Snooze the open scaling recommendation for 7 or 30 days (Pro, admin)' })
  @ApiHeader({
    name: CONNECTION_ID_HEADER,
    required: true,
    description: 'Connection ID of the cluster',
  })
  async snooze(
    @ConnectionId({ required: true }) connectionId: string,
    @Body() body: unknown,
    @Req() request?: HttpRequest,
  ): Promise<ScaleRecommendation> {
    this.requireAdmin(request);
    const { days, note } = parseSnooze(body);
    const actor = request?.actor ?? null;
    try {
      return await this.service.snooze(
        connectionId,
        days,
        note,
        actor ? { userId: actor.userId, email: actor.email } : null,
      );
    } catch (error) {
      if (error instanceof ScaleRecommendationNotOpen) throw new NotFoundException(error.message);
      if (error instanceof ScaleRecommendationConflict) throw new ConflictException(error.message);
      throw error;
    }
  }

  @Delete('snooze')
  @UseGuards(LicenseGuard)
  @RequiresFeature(Feature.SCALING_RECOMMENDATION)
  @ApiOperation({ summary: 'End the snooze of the open scaling recommendation (Pro, admin)' })
  @ApiHeader({
    name: CONNECTION_ID_HEADER,
    required: true,
    description: 'Connection ID of the cluster',
  })
  async unsnooze(
    @ConnectionId({ required: true }) connectionId: string,
    @Req() request?: HttpRequest,
  ): Promise<ScaleRecommendation> {
    this.requireAdmin(request);
    try {
      return await this.service.unsnooze(connectionId);
    } catch (error) {
      if (error instanceof ScaleRecommendationNotOpen) throw new NotFoundException(error.message);
      if (error instanceof ScaleRecommendationConflict) throw new ConflictException(error.message);
      throw error;
    }
  }
}
