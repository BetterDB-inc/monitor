import { Test, TestingModule } from '@nestjs/testing';
import { WebhookEventsProService } from '../webhook-events-pro.service';
import { WebhookDispatcherService } from '@app/webhooks/webhook-dispatcher.service';
import {
  WebhookEventType,
  PlacementActionStartedData,
  PlacementActionProposedData,
  PlacementActionCompletedData,
  PlacementActionRolledBackData,
  PlacementModeChangedData,
  getRequiredTierForEvent,
  Tier,
} from '@betterdb/shared';
import { LicenseService } from '@proprietary/licenses';

describe('WebhookEventsProService - dispatchPlacementActionStarted', () => {
  let service: WebhookEventsProService;
  let webhookDispatcher: { dispatchEvent: jest.Mock };
  let licenseService: { getLicenseTier: jest.Mock };

  const data: PlacementActionStartedData = {
    actionId: 'action-1',
    kind: 'spread',
    mode: 'approve',
    approvedBy: 'ui',
    sourceShardId: 'a0000000',
    moves: [{ targetShardId: 'b0000000', targetAddr: '10.0.0.2:6379', slots: 10 }],
    slots: 10,
    message: 'Moving 10 slots off 10.0.0.1:6379 in 1 step: 10 to 10.0.0.2:6379.',
    timestamp: 1_700_000_000_000,
    instance: { host: '10.0.0.1', port: 6379 },
    connectionId: 'conn-7',
  };

  beforeEach(async () => {
    webhookDispatcher = { dispatchEvent: jest.fn().mockResolvedValue(undefined) };
    licenseService = { getLicenseTier: jest.fn().mockReturnValue('pro') };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WebhookEventsProService,
        { provide: WebhookDispatcherService, useValue: webhookDispatcher },
        { provide: LicenseService, useValue: licenseService },
      ],
    }).compile();
    service = module.get(WebhookEventsProService);
  });

  it('is a Pro event', () => {
    expect(getRequiredTierForEvent(WebhookEventType.PLACEMENT_ACTION_STARTED)).toBe(Tier.pro);
  });

  it('dispatches the action and its moves keyed to the connection', async () => {
    await service.dispatchPlacementActionStarted(data);

    const { connectionId, ...payload } = data;
    expect(webhookDispatcher.dispatchEvent).toHaveBeenCalledWith(
      WebhookEventType.PLACEMENT_ACTION_STARTED,
      { ...payload, metricType: 'placement_action', value: 10 },
      connectionId,
    );
  });

  it('skips the event without a Pro license', async () => {
    licenseService.getLicenseTier.mockReturnValue('community');
    await service.dispatchPlacementActionStarted(data);
    expect(webhookDispatcher.dispatchEvent).not.toHaveBeenCalled();
  });
});

describe('WebhookEventsProService - dispatchPlacementActionProposed', () => {
  let service: WebhookEventsProService;
  let webhookDispatcher: { dispatchEvent: jest.Mock };
  let licenseService: { getLicenseTier: jest.Mock };

  const data: PlacementActionProposedData = {
    actionId: 'action-2',
    sourceShardId: 'a0000000',
    moves: [{ targetShardId: 'b0000000', targetAddr: '10.0.0.2:6379', slots: 10 }],
    slots: 10,
    message: 'Proposes moving 10 slots off 10.0.0.1:6379 in 1 step: 10 to 10.0.0.2:6379.',
    expiresAt: 1_700_001_800_000,
    timestamp: 1_700_000_000_000,
    instance: { host: '10.0.0.1', port: 6379 },
    connectionId: 'conn-7',
  };

  beforeEach(async () => {
    webhookDispatcher = { dispatchEvent: jest.fn().mockResolvedValue(undefined) };
    licenseService = { getLicenseTier: jest.fn().mockReturnValue('pro') };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WebhookEventsProService,
        { provide: WebhookDispatcherService, useValue: webhookDispatcher },
        { provide: LicenseService, useValue: licenseService },
      ],
    }).compile();
    service = module.get(WebhookEventsProService);
  });

  it('is a Pro event', () => {
    expect(getRequiredTierForEvent(WebhookEventType.PLACEMENT_ACTION_PROPOSED)).toBe(Tier.pro);
  });

  it('dispatches the proposal and its moves keyed to the connection', async () => {
    await service.dispatchPlacementActionProposed(data);

    const { connectionId, ...payload } = data;
    expect(webhookDispatcher.dispatchEvent).toHaveBeenCalledWith(
      WebhookEventType.PLACEMENT_ACTION_PROPOSED,
      { ...payload, metricType: 'placement_action', value: 10 },
      connectionId,
    );
  });

  it('skips the event without a Pro license', async () => {
    licenseService.getLicenseTier.mockReturnValue('community');
    await service.dispatchPlacementActionProposed(data);
    expect(webhookDispatcher.dispatchEvent).not.toHaveBeenCalled();
  });
});

describe('WebhookEventsProService - placement verdict events', () => {
  let service: WebhookEventsProService;
  let webhookDispatcher: { dispatchEvent: jest.Mock };
  let licenseService: { getLicenseTier: jest.Mock };

  const moved = {
    sourceShardId: 'a0000000',
    moves: [{ targetShardId: 'b0000000', targetAddr: '10.0.0.2:6379', slots: 10 }],
    slots: 10,
    timestamp: 1_700_000_000_000,
    instance: { host: '10.0.0.1', port: 6379 },
    connectionId: 'conn-7',
  };
  const completed: PlacementActionCompletedData = {
    ...moved,
    actionId: 'action-1',
    kind: 'spread',
    state: 'ineffective',
    verdict: 'ineffective',
    projectedDrop: 0.3,
    actualDrop: 0.05,
    windowMinutes: 10,
    worse: [],
    message: 'The slot move off 10.0.0.1:6379 did not lower its node CPU as projected.',
  };
  const rolledBack: PlacementActionRolledBackData = {
    ...moved,
    actionId: 'action-1',
    rollbackActionId: 'action-2',
    state: 'rolled_back',
    trigger: 'verdict',
    worse: [{ nodeId: 'b0000000', rule: 'ping', value: 80, limit: 50 }],
    message: 'Rolled back the slot move off 10.0.0.1:6379.',
  };

  beforeEach(async () => {
    webhookDispatcher = { dispatchEvent: jest.fn().mockResolvedValue(undefined) };
    licenseService = { getLicenseTier: jest.fn().mockReturnValue('pro') };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WebhookEventsProService,
        { provide: WebhookDispatcherService, useValue: webhookDispatcher },
        { provide: LicenseService, useValue: licenseService },
      ],
    }).compile();
    service = module.get(WebhookEventsProService);
  });

  it('are Pro events', () => {
    expect(getRequiredTierForEvent(WebhookEventType.PLACEMENT_ACTION_COMPLETED)).toBe(Tier.pro);
    expect(getRequiredTierForEvent(WebhookEventType.PLACEMENT_ACTION_ROLLED_BACK)).toBe(Tier.pro);
  });

  it('dispatches the verdict of a finished move with its actual drop as the value', async () => {
    await service.dispatchPlacementActionCompleted(completed);

    const { connectionId, ...payload } = completed;
    expect(webhookDispatcher.dispatchEvent).toHaveBeenCalledWith(
      WebhookEventType.PLACEMENT_ACTION_COMPLETED,
      { ...payload, metricType: 'placement_action', value: 0.05, baseline: 0.3 },
      connectionId,
    );
  });

  it('dispatches a null value for a drop that was not measured', async () => {
    await service.dispatchPlacementActionCompleted({
      ...completed,
      state: 'succeeded',
      verdict: 'worse',
      actualDrop: null,
    });

    expect(webhookDispatcher.dispatchEvent).toHaveBeenCalledWith(
      WebhookEventType.PLACEMENT_ACTION_COMPLETED,
      expect.objectContaining({ actualDrop: null, value: null, baseline: 0.3 }),
      'conn-7',
    );
  });

  it('dispatches a rollback with its slots as the value', async () => {
    await service.dispatchPlacementActionRolledBack(rolledBack);

    const { connectionId, ...payload } = rolledBack;
    expect(webhookDispatcher.dispatchEvent).toHaveBeenCalledWith(
      WebhookEventType.PLACEMENT_ACTION_ROLLED_BACK,
      { ...payload, metricType: 'placement_rollback', value: 10 },
      connectionId,
    );
  });

  it('skips both without a Pro license', async () => {
    licenseService.getLicenseTier.mockReturnValue('community');
    await service.dispatchPlacementActionCompleted(completed);
    await service.dispatchPlacementActionRolledBack(rolledBack);
    expect(webhookDispatcher.dispatchEvent).not.toHaveBeenCalled();
  });
});

describe('WebhookEventsProService - dispatchPlacementModeChanged', () => {
  let service: WebhookEventsProService;
  let webhookDispatcher: { dispatchEvent: jest.Mock };
  let licenseService: { getLicenseTier: jest.Mock };

  const changed: PlacementModeChangedData = {
    connectionId: 'conn-7',
    from: 'approve',
    to: 'auto',
    reason: 'admin',
    actor: { via: 'session', userId: 'u1', email: 'u1@example.com' },
    detail: null,
    timestamp: 1_700_000_000_000,
    instance: { host: '10.0.0.1', port: 6379 },
  };

  beforeEach(async () => {
    webhookDispatcher = { dispatchEvent: jest.fn().mockResolvedValue(undefined) };
    licenseService = { getLicenseTier: jest.fn().mockReturnValue('pro') };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WebhookEventsProService,
        { provide: WebhookDispatcherService, useValue: webhookDispatcher },
        { provide: LicenseService, useValue: licenseService },
      ],
    }).compile();
    service = module.get(WebhookEventsProService);
  });

  it('dispatches the mode change for the connection', async () => {
    await service.dispatchPlacementModeChanged(changed);

    const { connectionId, ...payload } = changed;
    expect(webhookDispatcher.dispatchEvent).toHaveBeenCalledWith(
      WebhookEventType.PLACEMENT_MODE_CHANGED,
      { ...payload, metricType: 'placement_mode' },
      connectionId,
    );
  });

  it('is a Pro event', () => {
    expect(getRequiredTierForEvent(WebhookEventType.PLACEMENT_MODE_CHANGED)).toBe(Tier.pro);
  });

  it('skips it without a Pro license', async () => {
    licenseService.getLicenseTier.mockReturnValue('community');
    await service.dispatchPlacementModeChanged(changed);
    expect(webhookDispatcher.dispatchEvent).not.toHaveBeenCalled();
  });
});
