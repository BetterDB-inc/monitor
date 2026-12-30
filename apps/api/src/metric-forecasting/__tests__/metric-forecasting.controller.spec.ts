import { NotFoundException } from '@nestjs/common';
import { MetricForecastingController } from '../metric-forecasting.controller';
import { ENV_DEFAULT_ID } from '../../connections/connection-registry.service';

describe('MetricForecastingController', () => {
  let service: { getForecast: jest.Mock; getSettings: jest.Mock; updateSettings: jest.Mock };
  let registry: { get: jest.Mock };
  let controller: MetricForecastingController;

  beforeEach(() => {
    service = {
      getForecast: jest.fn().mockResolvedValue({}),
      getSettings: jest.fn().mockResolvedValue({}),
      updateSettings: jest.fn().mockResolvedValue({}),
    };
    registry = {
      get: jest.fn((id: string) => {
        if (id !== 'conn-1') throw new NotFoundException(`Connection '${id}' not found.`);
        return {};
      }),
    };
    controller = new MetricForecastingController(service as any, registry as any);
  });

  it.each([
    ['forecast', () => controller.getForecast('opsPerSec', 'unknown')],
    ['settings', () => controller.getSettings('opsPerSec', 'unknown')],
    ['update', () => controller.updateSettings('opsPerSec', 'unknown', { ceiling: 1 })],
  ])('answers 404 for an unknown connection id (%s)', async (_name, call) => {
    await expect(call()).rejects.toBeInstanceOf(NotFoundException);
    expect(service.getForecast).not.toHaveBeenCalled();
    expect(service.getSettings).not.toHaveBeenCalled();
    expect(service.updateSettings).not.toHaveBeenCalled();
  });

  it('passes a registered connection id through', async () => {
    await controller.getForecast('opsPerSec', 'conn-1');
    await controller.getSettings('usedMemory', 'conn-1');
    await controller.updateSettings('cpuTotal', 'conn-1', { ceiling: 90 });
    expect(service.getForecast).toHaveBeenCalledWith('conn-1', 'opsPerSec');
    expect(service.getSettings).toHaveBeenCalledWith('conn-1', 'usedMemory');
    expect(service.updateSettings).toHaveBeenCalledWith('conn-1', 'cpuTotal', { ceiling: 90 });
  });

  it('uses the env default connection when no id is sent', async () => {
    await controller.getSettings('opsPerSec', undefined);
    expect(registry.get).not.toHaveBeenCalled();
    expect(service.getSettings).toHaveBeenCalledWith(ENV_DEFAULT_ID, 'opsPerSec');
  });
});
