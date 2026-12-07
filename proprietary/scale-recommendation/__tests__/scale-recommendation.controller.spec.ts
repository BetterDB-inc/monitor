import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { DEFAULT_SCALE_RECOMMENDATION_SETTINGS, Feature } from '@betterdb/shared';
import { MemoryAdapter } from '@app/storage/adapters/memory.adapter';
import { ScaleRecommendationController } from '../scale-recommendation.controller';
import { ScaleRecommendationService } from '../scale-recommendation.service';
import { notSupportedEvaluation } from '../scale-evaluator';

const member = (role: 'admin' | 'member') => ({
  actor: {
    userId: 'u1',
    email: 'a@example.com',
    role,
    isOwner: false,
    via: 'session' as const,
    tokenId: null,
  },
});

async function setup(licensed: boolean) {
  const storage = new MemoryAdapter();
  await storage.initialize();
  const registry = {
    list: () => [],
    getConfig: (id: string) =>
      id === 'member-1'
        ? { id, name: 'm', host: 'h', port: 1, createdAt: 0, membership: { seedId: 'seed' } }
        : { id, name: 'seed', host: 'h', port: 1, createdAt: 0 },
    listMembers: () => [],
  };
  const service = new ScaleRecommendationService(
    storage,
    registry as never,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      hasFeature: (feature: Feature) => licensed && feature === Feature.SCALING_RECOMMENDATION,
    } as never,
  );
  await storage.saveScaleEvaluation({
    ...notSupportedEvaluation('seed', 1_000, 'no_primaries'),
    state: 'recommended',
    reason: null,
    currentShards: 3,
    targetShards: 5,
    uncappedTarget: 5,
    rules: ['cpu'],
  });
  await storage.createScaleRecommendation({
    id: 'rec-1',
    clusterId: 'seed',
    direction: 'out',
    status: 'open',
    openedAt: 1_000,
    updatedAt: 1_000,
    lastRecommendedAt: 1_000,
    quietMs: 0,
    quietCountedAt: null,
    revision: 0,
    highestTarget: 5,
    highestShards: 3,
    closedAt: null,
    currentShards: 3,
    targetShards: 5,
    uncappedTarget: 5,
    rules: ['cpu'],
    evidence: {
      cpu: notSupportedEvaluation('seed', 0, 'no_primaries').cpu,
      memory: notSupportedEvaluation('seed', 0, 'no_primaries').memory,
      notes: [],
      projection: null,
      primaries: [],
      context: null,
      slotStats: 'unsupported',
      scaleIn: null,
    },
    targetHistory: [{ at: 1_000, from: null, to: 5 }],
    snooze: null,
    actedOn: null,
    clearedReason: null,
    clearedBlockers: null,
  });
  return { storage, service, controller: new ScaleRecommendationController(service) };
}

describe('ScaleRecommendationController', () => {
  it('shows Community the state and direction only', async () => {
    const { controller } = await setup(false);
    const read = await controller.get('member-1');
    expect(read).toEqual({
      tier: 'community',
      clusterId: 'seed',
      connectionId: 'member-1',
      state: 'recommended',
      reason: null,
      readyInMs: null,
      direction: 'out',
    });
  });

  it('shows Community the direction of a scale-in recommendation, and nothing more', async () => {
    const { controller, storage } = await setup(false);
    const evaluation = await storage.getScaleEvaluation('seed');
    await storage.saveScaleEvaluation({
      ...evaluation!,
      state: 'ok',
      targetShards: null,
      scaleIn: { recommended: true, targetShards: 4 } as never,
    });
    // Recommended in the evaluation, but no record is open yet: nothing to report.
    const [out] = await storage.listScaleRecommendations({ clusterId: 'seed' });
    await storage.updateScaleRecommendation({ ...out, status: 'cleared', closedAt: 2_000 });
    expect(await controller.get('seed')).toMatchObject({ tier: 'community', direction: null });
    await storage.createScaleRecommendation({
      ...out,
      id: 'rec-in',
      direction: 'in',
      currentShards: 5,
      targetShards: 4,
      uncappedTarget: 4,
    });
    expect(await controller.get('seed')).toEqual({
      tier: 'community',
      clusterId: 'seed',
      connectionId: 'seed',
      state: 'ok',
      reason: null,
      readyInMs: null,
      direction: 'in',
    });
  });

  it('shows Pro the evaluation, the open recommendation and the settings, under the cluster id', async () => {
    const { controller } = await setup(true);
    const read = await controller.get('member-1');
    expect(read).toMatchObject({
      tier: 'pro',
      clusterId: 'seed',
      evaluation: { state: 'recommended', targetShards: 5 },
      recommendation: { id: 'rec-1', targetShards: 5 },
      settings: DEFAULT_SCALE_RECOMMENDATION_SETTINGS,
    });
  });

  it('requires the scaling recommendation feature on every route but the state', () => {
    const reflector = new Reflector();
    expect(
      reflector.get('requiredFeature', ScaleRecommendationController.prototype.get),
    ).toBeUndefined();
    for (const handler of [
      'history',
      'getSettings',
      'updateSettings',
      'snooze',
      'unsnooze',
    ] as const) {
      expect(
        reflector.get('requiredFeature', ScaleRecommendationController.prototype[handler]),
      ).toBe(Feature.SCALING_RECOMMENDATION);
    }
  });

  it('lets only an admin snooze, and hides who snoozed from members', async () => {
    const { controller } = await setup(true);
    await expect(controller.snooze('seed', { days: 7 }, member('member'))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    const snoozed = await controller.snooze('seed', { days: 30, note: ' later ' }, member('admin'));
    expect(snoozed.snooze).toMatchObject({
      note: 'later',
      target: 5,
      by: { email: 'a@example.com' },
    });
    const [shown] = await controller.history('seed', member('member'));
    expect(shown.snooze?.by?.email).toBeNull();
    await controller.unsnooze('seed', member('admin'));
    const read = await controller.get('seed');
    expect(read.tier === 'pro' && read.recommendation?.snooze).toBeNull();
  });

  it('works without sign-in, as placement settings do', async () => {
    const { controller } = await setup(true);
    await expect(controller.snooze('seed', { days: 7 }, { actor: null })).resolves.toMatchObject({
      snooze: { by: null },
    });
  });

  it('refuses a snooze length other than 7 or 30 days, and a missing recommendation', async () => {
    const { controller, storage } = await setup(true);
    await expect(controller.snooze('seed', { days: 14 })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    const [open] = await storage.listScaleRecommendations({ clusterId: 'seed' });
    await storage.updateScaleRecommendation({ ...open, status: 'cleared', closedAt: 2_000 });
    await expect(controller.snooze('seed', { days: 7 })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses settings that do not validate, with one line per field', async () => {
    const { controller } = await setup(true);
    await expect(
      controller.updateSettings('seed', {
        ...DEFAULT_SCALE_RECOMMENDATION_SETTINGS,
        windowMinutes: 5,
      }),
    ).rejects.toMatchObject({
      response: { errors: [expect.stringMatching(/^windowMinutes:/)] },
    });
    await expect(
      controller.updateSettings('seed', DEFAULT_SCALE_RECOMMENDATION_SETTINGS, member('member')),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('lets only an admin turn scale in on', async () => {
    const { controller } = await setup(true);
    const on = { ...DEFAULT_SCALE_RECOMMENDATION_SETTINGS, scaleIn: true };
    await expect(controller.updateSettings('seed', on, member('member'))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect((await controller.getSettings('seed')).scaleIn).toBe(false);
    await expect(controller.updateSettings('seed', on, member('admin'))).resolves.toEqual(on);
    expect(await controller.getSettings('member-1')).toEqual(on);
  });

  it('clears the open recommendation when the setting is turned off', async () => {
    const { controller, service, storage } = await setup(true);
    const registry = (service as unknown as { registry: { list: () => unknown[] } }).registry;
    registry.list = () => [
      {
        id: 'seed',
        host: 'h',
        port: 1,
        name: 'seed',
        isConnected: true,
        capabilities: { clusterEnabled: true },
      },
    ];
    await controller.updateSettings('seed', {
      ...DEFAULT_SCALE_RECOMMENDATION_SETTINGS,
      enabled: false,
    });
    const [record] = await storage.listScaleRecommendations({ clusterId: 'seed' });
    expect(record.status).toBe('cleared');
    expect((await storage.getScaleEvaluation('seed'))?.reason).toBe('disabled');
  });
});
