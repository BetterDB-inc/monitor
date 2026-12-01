import {
  ANONYMOUS_PLACEMENT_ACTOR,
  SYSTEM_PLACEMENT_ACTOR,
  placementActor,
} from '../placement-actor';

describe('placementActor', () => {
  const actor = {
    userId: 'u1',
    email: 'a@example.com',
    role: 'admin',
    via: 'token',
    tokenId: 't1',
  } as never;

  it('records the signed-in actor with how they reached the monitor', () => {
    expect(placementActor({ actor }, { enabled: true })).toEqual({
      userId: 'u1',
      email: 'a@example.com',
      via: 'token',
      tokenId: 't1',
    });
    expect(placementActor({ actor }, undefined)).toMatchObject({ userId: 'u1' });
  });

  it('records an anonymous actor when the workspace is off or nobody signed in', () => {
    expect(placementActor({ actor }, { enabled: false })).toEqual(ANONYMOUS_PLACEMENT_ACTOR);
    expect(placementActor({ actor: null }, { enabled: true })).toEqual(ANONYMOUS_PLACEMENT_ACTOR);
  });

  it('names the autopilot apart from any person', () => {
    expect(SYSTEM_PLACEMENT_ACTOR).toEqual({
      userId: 'system:placement',
      email: 'placement-autopilot',
      via: 'system',
      tokenId: null,
    });
  });
});
