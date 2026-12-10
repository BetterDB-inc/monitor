import type { DiscoveredNode } from '@app/cluster/cluster-discovery.service';
import { readPlacementPrimaryFacts, unreadableAmong } from '../placement-primaries';

const node = (
  id: string,
  role: DiscoveredNode['role'],
  slots: number[][],
  state: DiscoveredNode['state'] = 'healthy',
): DiscoveredNode => ({
  id,
  address: `${id}:7000`,
  role,
  slots,
  configEpoch: 1,
  state,
  flags: [],
});

const valkeyInfo = { server: { valkey_version: '9.0.1', redis_version: '7.2.4' } };
const listedReply = [[['cluster|migrateslots', -4, [], 0, 0, 0]]];
const modulesInfo =
  '# Modules\r\nmodule:name=ldap,ver=1,api=1,filters=0,usedby=[],using=[],options=[]\r\n';

describe('unreadableAmong', () => {
  it('names only the nodes whose module read failed', async () => {
    await expect(
      unreadableAmong(['a', 'b', 'c'], async (id) => {
        if (id === 'b') throw new Error('timed out');
        return '# Modules\r\n';
      }),
    ).resolves.toEqual(['b']);
  });
});

describe('readPlacementPrimaryFacts', () => {
  it('reads every primary that owns slots, and the modules of a healthy primary that owns none', async () => {
    const info = jest.fn(async () => valkeyInfo);
    const migrateSlotsInfo = jest.fn(async () => listedReply);
    const modules = jest.fn(async () => modulesInfo);

    const facts = await readPlacementPrimaryFacts(
      [
        node('a', 'master', [[0, 100]]),
        node('b', 'master', []),
        node('c', 'replica', [[0, 100]]),
        node('d', 'master', [], 'suspect'),
      ],
      { info, migrateSlotsInfo, modules },
    );

    expect(facts).toEqual([
      {
        address: 'a:7000',
        server: { dbType: 'valkey', version: '9.0.1' },
        migrateSlotsCommand: true,
        modulesBlockingMigration: ['ldap'],
        serverInfo: valkeyInfo.server,
      },
      {
        address: 'b:7000',
        server: null,
        migrateSlotsCommand: null,
        modulesBlockingMigration: ['ldap'],
        ownsNoSlots: true,
      },
      {
        address: 'd:7000',
        server: null,
        migrateSlotsCommand: null,
        ownsNoSlots: true,
      },
    ]);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith('a');
    expect(migrateSlotsInfo).toHaveBeenCalledTimes(1);
    expect(migrateSlotsInfo).toHaveBeenCalledWith('a');
    expect(modules).toHaveBeenCalledTimes(2);
    expect(modules).toHaveBeenNthCalledWith(1, 'a');
    expect(modules).toHaveBeenNthCalledWith(2, 'b');
  });

  it('sends INFO, COMMAND INFO and INFO modules to a primary at the same time', async () => {
    const started: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const read = readPlacementPrimaryFacts([node('a', 'master', [[0, 1]])], {
      info: async () => {
        started.push('info');
        await gate;
        return valkeyInfo;
      },
      migrateSlotsInfo: async () => {
        started.push('command');
        await gate;
        return listedReply;
      },
      modules: async () => {
        started.push('modules');
        await gate;
        return modulesInfo;
      },
    });

    await new Promise((resolve) => setImmediate(resolve));
    expect(started).toEqual(['info', 'command', 'modules']);
    release();
    await read;
  });

  it('marks a healthy empty primary unreadable when its modules cannot be read', async () => {
    const modules = jest.fn(async (id: string) => {
      if (id === 'b') throw new Error('timed out');
      return modulesInfo;
    });

    const facts = await readPlacementPrimaryFacts(
      [node('a', 'master', [[0, 100]]), node('b', 'master', [])],
      {
        info: async () => valkeyInfo,
        migrateSlotsInfo: async () => listedReply,
        modules,
      },
    );

    expect(facts).toEqual([
      {
        address: 'a:7000',
        server: { dbType: 'valkey', version: '9.0.1' },
        migrateSlotsCommand: true,
        modulesBlockingMigration: ['ldap'],
        serverInfo: valkeyInfo.server,
      },
      {
        address: 'b:7000',
        server: null,
        migrateSlotsCommand: null,
        ownsNoSlots: true,
        modulesUnreadable: true,
      },
    ]);
  });

  it('leaves the command, the server and the modules unknown when their reads fail', async () => {
    const facts = await readPlacementPrimaryFacts([node('a', 'master', [[0, 1]])], {
      info: async () => undefined,
      migrateSlotsInfo: async () => {
        throw new Error('timed out');
      },
      modules: async () => {
        throw new Error('timed out');
      },
    });

    expect(facts).toEqual([
      {
        address: 'a:7000',
        server: null,
        migrateSlotsCommand: null,
        modulesBlockingMigration: null,
        serverInfo: undefined,
      },
    ]);
  });
});
