import { Controller, Get, Put, Body, Param } from '@nestjs/common';
import { MetricForecastingService } from './metric-forecasting.service';
import { MetricKindValidationPipe } from './pipes/metric-kind-validation.pipe';
import { UpdateMetricForecastSettingsDto } from './dto/update-metric-forecast-settings.dto';
import { ConnectionId } from '../common/decorators/connection-id.decorator';
import { ConnectionRegistry, ENV_DEFAULT_ID } from '../connections/connection-registry.service';
import type {
  MetricForecast,
  MetricForecastSettings,
  MetricKind,
} from '@betterdb/shared';

@Controller('metric-forecasting')
export class MetricForecastingController {
  constructor(
    private readonly service: MetricForecastingService,
    private readonly connectionRegistry: ConnectionRegistry,
  ) {}

  @Get(':metricKind/forecast')
  async getForecast(
    @Param('metricKind', MetricKindValidationPipe) metricKind: MetricKind,
    @ConnectionId() connectionId?: string,
  ): Promise<MetricForecast> {
    return this.service.getForecast(this.resolveConnectionId(connectionId), metricKind);
  }

  @Get(':metricKind/settings')
  async getSettings(
    @Param('metricKind', MetricKindValidationPipe) metricKind: MetricKind,
    @ConnectionId() connectionId?: string,
  ): Promise<MetricForecastSettings> {
    return this.service.getSettings(this.resolveConnectionId(connectionId), metricKind);
  }

  @Put(':metricKind/settings')
  async updateSettings(
    @Param('metricKind', MetricKindValidationPipe) metricKind: MetricKind,
    @ConnectionId() connectionId?: string,
    @Body() updates?: UpdateMetricForecastSettingsDto,
  ): Promise<MetricForecastSettings> {
    return this.service.updateSettings(
      this.resolveConnectionId(connectionId),
      metricKind,
      updates || {},
    );
  }

  // An explicit connection id must name a registered connection (404 otherwise,
  // as on other connection-scoped routes); without one, the env default is used.
  private resolveConnectionId(connectionId?: string): string {
    if (!connectionId) return ENV_DEFAULT_ID;
    this.connectionRegistry.get(connectionId);
    return connectionId;
  }
}
