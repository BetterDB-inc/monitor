import {
  isAclRefusal,
  judgePlacementSupport,
  judgeUnconnectedPlacement,
  managedPlacementProvider,
  migrateSlotsListed,
  moduleRefusalOf,
  modulesBlockingMigration,
  type PlacementSupportFacts,
} from '../placement-support';

const valkey9 = { dbType: 'valkey' as const, version: '9.0.1' };

function facts(overrides: Partial<PlacementSupportFacts> = {}): PlacementSupportFacts {
  return {
    clusterEnabled: true,
    clusterUnread: false,
    managedProvider: null,
    clusterWideView: true,
    slotStats: true,
    dialsDataNodes: true,
    primaries: [
      { address: '10.0.0.1:7001', server: valkey9, migrateSlotsCommand: true },
      { address: '10.0.0.2:7002', server: valkey9, migrateSlotsCommand: true },
    ],
    aclDenied: false,
    slotMigrationFlag: true,
    memoryStorage: false,
    signIn: true,
    cloud: false,
    autoFlag: true,
    autoEntitled: true,
    ...overrides,
  };
}

const blockedBy = (f: PlacementSupportFacts) => {
  const verdict = judgePlacementSupport(f);
  return Object.fromEntries(
    Object.entries(verdict.modes).map(([mode, state]) => [mode, state.blockedBy]),
  );
};

describe('judgePlacementSupport', () => {
  it('supports every mode on a self-hosted Valkey 9 cluster', () => {
    const verdict = judgePlacementSupport(facts());
    expect(verdict.issues).toEqual([]);
    expect(Object.values(verdict.modes).every((mode) => mode.available)).toBe(true);
  });

  it('keeps Observe available whatever the reason', () => {
    const verdict = judgePlacementSupport(facts({ clusterEnabled: false }));
    expect(verdict.modes.observe).toEqual({ available: true, blockedBy: null });
  });

  it('limits a standalone server to Observe and reports only not_cluster', () => {
    const verdict = judgePlacementSupport(facts({ clusterEnabled: false, primaries: null }));
    expect(verdict.issues.map((issue) => issue.reason)).toEqual(['not_cluster']);
    expect(blockedBy(facts({ clusterEnabled: false, primaries: null }))).toEqual({
      observe: null,
      recommend: 'not_cluster',
      approve: 'not_cluster',
      auto: 'not_cluster',
    });
  });

  it('marks not_cluster unread when the cluster probe failed', () => {
    const verdict = judgePlacementSupport(
      facts({ clusterEnabled: false, clusterUnread: true, primaries: null }),
    );
    expect(verdict.issues).toEqual([
      {
        reason: 'not_cluster',
        detail: 'Whether this server runs in cluster mode could not be read (INFO cluster failed).',
        unread: true,
      },
    ]);
  });

  it.each([
    ['per_node_connections', { clusterWideView: false }],
    ['slot_stats_off', { slotStats: false }],
    ['not_dialed', { dialsDataNodes: false, primaries: null }],
  ] as const)('limits %s to Observe', (reason, overrides) => {
    expect(blockedBy(facts(overrides))).toEqual({
      observe: null,
      recommend: reason,
      approve: reason,
      auto: reason,
    });
  });

  it('keeps Recommend for a managed provider and names it', () => {
    const verdict = judgePlacementSupport(facts({ managedProvider: 'AWS ElastiCache' }));
    expect(verdict.issues[0]).toMatchObject({ reason: 'provider_managed', provider: 'AWS ElastiCache' });
    expect(verdict.issues[0].detail).toContain('Managed by AWS ElastiCache');
    expect(blockedBy(facts({ managedProvider: 'AWS ElastiCache' }))).toEqual({
      observe: null,
      recommend: null,
      approve: 'provider_managed',
      auto: 'provider_managed',
    });
  });

  it('marks a Valkey primary before 9.0 as server_version, naming the node', () => {
    const verdict = judgePlacementSupport(
      facts({
        primaries: [
          { address: '10.0.0.1:7001', server: valkey9, migrateSlotsCommand: true },
          { address: '10.0.0.2:7002', server: { dbType: 'valkey', version: '8.1.4' }, migrateSlotsCommand: false },
        ],
      }),
    );
    expect(verdict.issues.map((issue) => issue.reason)).toEqual(['server_version']);
    expect(verdict.issues[0].detail).toContain('10.0.0.2:7002');
    expect(verdict.modes.recommend.available).toBe(true);
    expect(verdict.modes.approve.blockedBy).toBe('server_version');
  });

  it('marks Redis 8.4+ as copy_only', () => {
    const redis = { dbType: 'redis' as const, version: '8.4.0' };
    const verdict = judgePlacementSupport(
      facts({
        primaries: [
          { address: 'a:1', server: redis, migrateSlotsCommand: false },
          { address: 'b:2', server: redis, migrateSlotsCommand: false },
        ],
      }),
    );
    expect(verdict.issues.map((issue) => issue.reason)).toEqual(['copy_only']);
    expect(verdict.modes.approve.blockedBy).toBe('copy_only');
  });

  it('marks Redis before 8.4 as server_version', () => {
    const redis = { dbType: 'redis' as const, version: '7.2.4' };
    const verdict = judgePlacementSupport(
      facts({ primaries: [{ address: 'a:1', server: redis, migrateSlotsCommand: false }] }),
    );
    expect(verdict.issues.map((issue) => issue.reason)).toEqual(['server_version']);
  });

  it('names only the primaries that block in a mixed Valkey and Redis cluster', () => {
    const verdict = judgePlacementSupport(
      facts({
        primaries: [
          { address: 'a:1', server: valkey9, migrateSlotsCommand: true },
          {
            address: 'b:1',
            server: { dbType: 'redis', version: '7.4.0' },
            migrateSlotsCommand: false,
          },
          {
            address: 'c:1',
            server: { dbType: 'redis', version: '8.4.0' },
            migrateSlotsCommand: true,
          },
        ],
      }),
    );
    expect(verdict.issues[0]).toEqual({
      reason: 'server_version',
      detail:
        'Slot moves need Valkey 9.0 or later on every primary: b:1 runs redis 7.4.0, c:1 runs redis 8.4.0.',
    });
  });

  it('treats a primary whose version could not be read as blocked', () => {
    const verdict = judgePlacementSupport(
      facts({ primaries: [{ address: 'a:1', server: null, migrateSlotsCommand: null }] }),
    );
    expect(verdict.issues.map((issue) => issue.reason)).toEqual(['server_version']);
    expect(verdict.issues[0].detail).toContain('a:1');
  });

  it('treats a cluster whose primaries could not be listed as blocked for Approve', () => {
    const verdict = judgePlacementSupport(facts({ primaries: null }));
    expect(verdict.modes.recommend.available).toBe(true);
    expect(verdict.modes.approve.blockedBy).toBe('server_version');
  });

  it('marks a renamed or disabled MIGRATESLOTS as command_unavailable', () => {
    const verdict = judgePlacementSupport(
      facts({
        primaries: [
          { address: 'a:1', server: valkey9, migrateSlotsCommand: true },
          { address: 'b:2', server: valkey9, migrateSlotsCommand: false },
        ],
      }),
    );
    expect(verdict.issues.map((issue) => issue.reason)).toEqual(['command_unavailable']);
    expect(verdict.issues[0].detail).toContain('b:2');
  });

  it('keeps a definite missing MIGRATESLOTS next to a server version that could not be read', () => {
    const verdict = judgePlacementSupport(
      facts({
        primaries: [
          { address: 'a:1', server: null, migrateSlotsCommand: null },
          { address: 'b:2', server: valkey9, migrateSlotsCommand: false },
        ],
      }),
    );
    expect(verdict.issues.map((issue) => [issue.reason, issue.unread ?? false])).toEqual([
      ['server_version', true],
      ['command_unavailable', false],
    ]);
  });

  it('treats an unread COMMAND INFO as command_unavailable', () => {
    const verdict = judgePlacementSupport(
      facts({ primaries: [{ address: 'a:1', server: valkey9, migrateSlotsCommand: null }] }),
    );
    expect(verdict.issues.map((issue) => issue.reason)).toEqual(['command_unavailable']);
  });

  it('marks the reasons that come from a read that failed as unread', () => {
    const unreadOf = (f: PlacementSupportFacts) => judgePlacementSupport(f).issues[0].unread;
    expect(unreadOf(facts({ primaries: null }))).toBe(true);
    expect(
      unreadOf(facts({ primaries: [{ address: 'a:1', server: null, migrateSlotsCommand: null }] })),
    ).toBe(true);
    expect(
      unreadOf(facts({ primaries: [{ address: 'a:1', server: valkey9, migrateSlotsCommand: null }] })),
    ).toBe(true);
  });

  it('leaves a refused or missing command and an old server as lasting', () => {
    const unreadOf = (f: PlacementSupportFacts) => judgePlacementSupport(f).issues[0].unread;
    expect(
      unreadOf(
        facts({
          primaries: [
            { address: 'a:1', server: valkey9, migrateSlotsCommand: false },
            { address: 'b:1', server: valkey9, migrateSlotsCommand: null },
          ],
        }),
      ),
    ).toBeUndefined();
    expect(
      unreadOf(
        facts({
          primaries: [
            { address: 'a:1', server: { dbType: 'valkey' as const, version: '8.1.0' }, migrateSlotsCommand: true },
          ],
        }),
      ),
    ).toBeUndefined();
  });

  it('reports a readable primary on an old server as lasting while another cannot be read', () => {
    const verdict = judgePlacementSupport(
      facts({
        primaries: [
          { address: 'a:1', server: null, migrateSlotsCommand: null },
          {
            address: 'b:1',
            server: { dbType: 'valkey' as const, version: '8.1.0' },
            migrateSlotsCommand: true,
          },
        ],
      }),
    );
    expect(verdict.issues[0]).toEqual({
      reason: 'server_version',
      detail:
        'Slot moves need Valkey 9.0 or later on every primary: b:1 runs valkey 8.1.0. The server version could not be read on a:1.',
    });
  });

  it('keeps the version unread while every readable primary runs Valkey 9', () => {
    const verdict = judgePlacementSupport(
      facts({
        primaries: [
          { address: 'a:1', server: null, migrateSlotsCommand: null },
          { address: 'b:1', server: valkey9, migrateSlotsCommand: true },
        ],
      }),
    );
    expect(verdict.issues[0]).toEqual({
      reason: 'server_version',
      detail: 'The server version could not be read on a:1.',
      unread: true,
    });
  });

  it('checks the modules of a primary that owns no slots, and not its server', () => {
    const loaded = facts({
      primaries: [
        { address: 'a:1', server: valkey9, migrateSlotsCommand: true, modulesBlockingMigration: [] },
        {
          address: 'b:2',
          server: null,
          migrateSlotsCommand: null,
          modulesBlockingMigration: ['ldap'],
          ownsNoSlots: true,
        },
      ],
    });
    expect(judgePlacementSupport(loaded).issues).toEqual([
      {
        reason: 'module_unsupported',
        detail:
          'CLUSTER MIGRATESLOTS refuses while a module that does not declare atomic slot migration support is loaded: b:2 loads ldap.',
      },
    ]);
    const clear = facts({
      primaries: [
        { address: 'a:1', server: valkey9, migrateSlotsCommand: true, modulesBlockingMigration: [] },
        {
          address: 'b:2',
          server: null,
          migrateSlotsCommand: null,
          modulesBlockingMigration: [],
          ownsNoSlots: true,
        },
      ],
    });
    expect(judgePlacementSupport(clear).issues).toEqual([]);
  });

  it('blocks Approve and Auto on a loaded module that cannot migrate slots, naming it per primary', () => {
    const f = facts({
      primaries: [
        {
          address: 'a:1',
          server: valkey9,
          migrateSlotsCommand: true,
          modulesBlockingMigration: ['ldap', 'search'],
        },
        { address: 'b:2', server: valkey9, migrateSlotsCommand: true, modulesBlockingMigration: [] },
        {
          address: 'c:3',
          server: valkey9,
          migrateSlotsCommand: true,
          modulesBlockingMigration: ['ldap'],
        },
      ],
    });
    expect(judgePlacementSupport(f).issues).toEqual([
      {
        reason: 'module_unsupported',
        detail:
          'CLUSTER MIGRATESLOTS refuses while a module that does not declare atomic slot migration support is loaded: a:1 loads ldap, search; c:3 loads ldap.',
      },
    ]);
    expect(blockedBy(f)).toEqual({
      observe: null,
      recommend: null,
      approve: 'module_unsupported',
      auto: 'module_unsupported',
    });
  });

  it('finds no module reason when every module can migrate slots, or modules were not checked', () => {
    expect(
      judgePlacementSupport(
        facts({
          primaries: [
            { address: 'a:1', server: valkey9, migrateSlotsCommand: true, modulesBlockingMigration: [] },
          ],
        }),
      ).issues,
    ).toEqual([]);
    expect(judgePlacementSupport(facts()).issues).toEqual([]);
  });

  it('does not block the cluster when an empty primary could not be read', () => {
    const f = facts({
      primaries: [
        { address: 'a:1', server: valkey9, migrateSlotsCommand: true, modulesBlockingMigration: [] },
        {
          address: 'b:2',
          server: null,
          migrateSlotsCommand: null,
          ownsNoSlots: true,
          modulesUnreadable: true,
        },
      ],
    });
    expect(judgePlacementSupport(f).issues).toEqual([]);
    expect(blockedBy(f).approve).toBeNull();
  });

  it('marks module_unsupported unread when the modules of a primary could not be read', () => {
    const verdict = judgePlacementSupport(
      facts({
        primaries: [
          { address: 'a:1', server: valkey9, migrateSlotsCommand: true, modulesBlockingMigration: [] },
          { address: 'b:2', server: valkey9, migrateSlotsCommand: true, modulesBlockingMigration: null },
        ],
      }),
    );
    expect(verdict.issues).toEqual([
      {
        reason: 'module_unsupported',
        detail: 'Whether the loaded modules support atomic slot migration could not be read on b:2.',
        unread: true,
      },
    ]);
  });

  it('leaves the modules to server_version on a server older than Valkey 9.0', () => {
    const verdict = judgePlacementSupport(
      facts({
        primaries: [
          {
            address: 'a:1',
            server: { dbType: 'valkey' as const, version: '8.1.0' },
            migrateSlotsCommand: false,
            modulesBlockingMigration: ['search'],
          },
        ],
      }),
    );
    expect(verdict.issues.map((issue) => issue.reason)).toEqual(['server_version']);
  });

  it('blocks Approve and Auto on a module the server named when it refused a slot move', () => {
    const f = facts({ moduleRefused: 'ldap' });
    expect(judgePlacementSupport(f).issues).toEqual([
      {
        reason: 'module_unsupported',
        detail:
          'CLUSTER MIGRATESLOTS was refused because the module ldap does not support atomic slot migration.',
      },
    ]);
    expect(blockedBy(f)).toMatchObject({ recommend: null, approve: 'module_unsupported' });
  });

  it('lists module_unsupported after command_unavailable and before acl', () => {
    const verdict = judgePlacementSupport(
      facts({
        aclDenied: true,
        primaries: [
          {
            address: 'a:1',
            server: valkey9,
            migrateSlotsCommand: false,
            modulesBlockingMigration: ['ldap'],
          },
        ],
      }),
    );
    expect(verdict.issues.map((issue) => issue.reason)).toEqual([
      'command_unavailable',
      'module_unsupported',
      'acl',
    ]);
  });

  it('blocks Approve and Auto on acl and on the slot migration flag', () => {
    expect(blockedBy(facts({ aclDenied: true }))).toMatchObject({ recommend: null, approve: 'acl', auto: 'acl' });
    expect(blockedBy(facts({ slotMigrationFlag: false }))).toMatchObject({
      recommend: null,
      approve: 'flag_off',
      auto: 'flag_off',
    });
  });

  it('gates memory storage on Approve and Auto only', () => {
    expect(blockedBy(facts({ memoryStorage: true }))).toEqual({
      observe: null,
      recommend: null,
      approve: 'memory_storage',
      auto: 'memory_storage',
    });
  });

  it('gates no sign-in on Auto only', () => {
    expect(blockedBy(facts({ signIn: false }))).toEqual({
      observe: null,
      recommend: null,
      approve: null,
      auto: 'no_sign_in',
    });
  });

  it('gates no sign-in on Approve too in a cloud workspace', () => {
    const f = facts({ signIn: false, cloud: true });
    expect(blockedBy(f)).toEqual({
      observe: null,
      recommend: null,
      approve: 'no_sign_in',
      auto: 'no_sign_in',
    });
    expect(judgePlacementSupport(f).issues).toEqual([
      {
        reason: 'no_sign_in',
        detail: 'Approve and Auto need workspace roles, which cloud workspaces do not check yet.',
      },
    ]);
  });

  it('blocks Auto with auto_flag_off when BETTERDB_PLACEMENT_AUTO is not true', () => {
    const f = facts({ autoFlag: false });
    expect(blockedBy(f)).toEqual({
      observe: null,
      recommend: null,
      approve: null,
      auto: 'auto_flag_off',
    });
    expect(judgePlacementSupport(f).issues).toEqual([
      {
        reason: 'auto_flag_off',
        detail: 'Auto is off on this install (BETTERDB_PLACEMENT_AUTO).',
      },
    ]);
  });

  it('blocks Auto with tier below Enterprise', () => {
    const f = facts({ autoEntitled: false });
    expect(blockedBy(f)).toEqual({ observe: null, recommend: null, approve: null, auto: 'tier' });
    expect(judgePlacementSupport(f).issues).toEqual([
      { reason: 'tier', detail: 'Auto needs an Enterprise licence.' },
    ]);
  });

  it('offers Auto on Enterprise with both flags and sign-in', () => {
    expect(judgePlacementSupport(facts()).modes.auto).toEqual({ available: true, blockedBy: null });
  });

  it('lists every failing reason in order and picks the first that blocks each mode', () => {
    const f = facts({
      managedProvider: 'Redis Cloud',
      slotStats: false,
      memoryStorage: true,
      signIn: false,
      slotMigrationFlag: false,
      autoFlag: false,
      autoEntitled: false,
    });
    const verdict = judgePlacementSupport(f);
    expect(verdict.issues.map((issue) => issue.reason)).toEqual([
      'provider_managed',
      'slot_stats_off',
      'flag_off',
      'memory_storage',
      'no_sign_in',
      'tier',
      'auto_flag_off',
    ]);
    expect(blockedBy(f)).toEqual({
      observe: null,
      recommend: 'slot_stats_off',
      approve: 'provider_managed',
      auto: 'provider_managed',
    });
  });
});

describe('managedPlacementProvider', () => {
  const env = process.env.MONITOR_PROVIDER_OVERRIDE;
  afterEach(() => {
    if (env === undefined) delete process.env.MONITOR_PROVIDER_OVERRIDE;
    else process.env.MONITOR_PROVIDER_OVERRIDE = env;
  });

  it.each([
    ['clustercfg.prod.abc123.use1.cache.amazonaws.com', 'AWS ElastiCache'],
    ['clustercfg.prod.abc123.memorydb.us-east-1.amazonaws.com', 'AWS MemoryDB'],
    ['10.1.2.3.internal.memorystore.googleapis.com', 'Google Memorystore'],
    ['redis-123.c1.us-east-1-2.ec2.redis-cloud.com', 'Redis Cloud'],
    ['eu1-fine-cat-123.upstash.io', 'Upstash'],
    ['myname.redis.cache.windows.net', 'Azure Cache for Redis'],
    ['valkey-abc.aivencloud.com', 'Aiven'],
  ])('names the provider of %s', (host, name) => {
    delete process.env.MONITOR_PROVIDER_OVERRIDE;
    expect(managedPlacementProvider(host, undefined)).toBe(name);
  });

  it('names Redis Cloud from a redislabs build id', () => {
    delete process.env.MONITOR_PROVIDER_OVERRIDE;
    expect(managedPlacementProvider('10.0.0.1', { redis_build_id: 'redislabs-abc' })).toBe('Redis Cloud');
  });

  it('does not take Amazon Linux for ElastiCache', () => {
    delete process.env.MONITOR_PROVIDER_OVERRIDE;
    expect(managedPlacementProvider('10.0.0.1', { os: 'Linux 5.10 amzn2 Amazon Linux' })).toBeNull();
  });

  it('honours an override naming a managed provider', () => {
    process.env.MONITOR_PROVIDER_OVERRIDE = 'elasticache';
    expect(managedPlacementProvider('10.0.0.1', undefined)).toBe('AWS ElastiCache');
  });

  it('ignores a self-hosted override', () => {
    process.env.MONITOR_PROVIDER_OVERRIDE = 'self-hosted';
    expect(managedPlacementProvider('10.0.0.1', undefined)).toBeNull();
  });

  it.each([
    ['clustercfg.prod.abc123.use1.cache.amazonaws.com', undefined],
    ['myname.redis.cache.windows.net', undefined],
    ['10.0.0.1', { redis_build_id: 'redislabs-abc' }],
  ])('takes a self-hosted override over what %s looks like', (host, server) => {
    process.env.MONITOR_PROVIDER_OVERRIDE = 'self-hosted';
    expect(managedPlacementProvider(host, server)).toBeNull();
  });

  it('takes an override naming a provider over the host', () => {
    process.env.MONITOR_PROVIDER_OVERRIDE = 'upstash';
    expect(managedPlacementProvider('myname.redis.cache.windows.net', undefined)).toBe('Upstash');
  });
});

describe('migrateSlotsListed', () => {
  it('finds the subcommand in a COMMAND INFO reply', () => {
    expect(migrateSlotsListed([['cluster|migrateslots', -4, ['admin'], 0, 0, 0]])).toBe(true);
  });

  it.each([[[null]], [[]], [null], ['ERR unknown']])('treats %j as missing', (reply) => {
    expect(migrateSlotsListed(reply)).toBe(false);
  });
});

describe('isAclRefusal', () => {
  it('takes a NOPERM reply as an acl refusal', () => {
    expect(
      isAclRefusal(
        'NOPERM User monitor has no permissions to run the cluster|migrateslots command',
      ),
    ).toBe(true);
    expect(isAclRefusal("ERR I don't know about node b0000000")).toBe(false);
  });
});

describe('modulesBlockingMigration', () => {
  it('names each module that does not declare atomic slot migration support', () => {
    const raw = [
      '# Modules',
      'module:name=ldap,ver=16843007,api=1,filters=0,usedby=[],using=[],options=[]',
      'module:name=bf,ver=10001,api=1,filters=0,usedby=[],using=[],options=[handle-io-errors]',
      'module:name=search,ver=66048,api=1,filters=0,usedby=[],using=[json],options=[handle-io-errors|handle-repl-async-load|no-implicit-signal-modified]',
      'module:name=lua,ver=1,api=1,filters=0,usedby=[],using=[],options=[handle-repl-async-load|handle-atomic-slot-migration]',
      '',
    ].join('\r\n');
    expect(modulesBlockingMigration(raw)).toEqual(['ldap', 'bf', 'search']);
  });

  it('finds none when every module declares it, or no module is loaded', () => {
    expect(
      modulesBlockingMigration(
        '# Modules\r\nmodule:name=lua,ver=1,api=1,filters=0,usedby=[],using=[],options=[handle-repl-async-load|handle-atomic-slot-migration]\r\n',
      ),
    ).toEqual([]);
    expect(modulesBlockingMigration('# Modules\r\n')).toEqual([]);
  });
});

describe('moduleRefusalOf', () => {
  it('names the module of a refusal for atomic slot migration support', () => {
    expect(
      moduleRefusalOf(
        'ERR The module ldap does not support atomic slot migrations. Please ensure all modules have declared support for atomic slot migration and try again',
      ),
    ).toBe('ldap');
    expect(moduleRefusalOf('NOPERM User monitor has no permissions')).toBeNull();
  });
});

describe('judgeUnconnectedPlacement', () => {
  it('keeps a cluster the monitor has not connected to on Observe', () => {
    const verdict = judgeUnconnectedPlacement();
    expect(verdict.issues).toEqual([
      { reason: 'not_connected', detail: 'The monitor has not connected to this cluster yet.' },
    ]);
    expect(verdict.modes.observe).toEqual({ available: true, blockedBy: null });
    expect(verdict.modes.recommend).toEqual({ available: false, blockedBy: 'not_connected' });
  });
});
