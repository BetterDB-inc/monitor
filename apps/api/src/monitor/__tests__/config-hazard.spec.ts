import {
  AppendfsyncHazardInput,
  ConfigHazardInput,
  SentinelDnsHazardInput,
  evaluateAclAofHazard,
  evaluateAppendfsyncHazard,
  evaluateClusterCrcHazard,
  evaluateForkCheckBasisHazard,
  evaluateSentinelDnsResolutionHazard,
} from '../config-hazard';

// ACL GETUSER shapes mirror acl-checker.ts: RESP2 flat pair array or RESP3 record.
const resp3User = (flags: string[], commands: string, keys: string, channels: string) => ({
  flags,
  commands,
  keys,
  channels,
});

const resp2User = (flags: string[], commands: string, keys: string, channels: string) => [
  'flags',
  flags,
  'commands',
  commands,
  'keys',
  keys,
  'channels',
  channels,
];

const input = (over: Partial<ConfigHazardInput>): ConfigHazardInput => {
  return {
    appendonly: 'yes',
    version: '8.1.0',
    aclGetUserResult: resp3User(['off'], '-@all', '', ''),
    ...over,
  };
};

describe('evaluateAclAofHazard', () => {
  it('fires the hazard when AOF is on and default is off without the workaround grant', () => {
    const finding = evaluateAclAofHazard(input({}));
    expect(finding).not.toBeNull();
    expect(finding?.status).toBe('hazard');
    expect(finding?.id).toBe('default-user-aof-data-loss');
    expect(finding?.message).toContain('valkey#3983');
    expect(finding?.message).toContain('+@all ~* &*');
  });

  it('parses the RESP2 pair-array shape identically', () => {
    const finding = evaluateAclAofHazard(
      input({ aclGetUserResult: resp2User(['off'], '-@all', '', '') }),
    );
    expect(finding?.status).toBe('hazard');
  });

  it('returns null when AOF is off', () => {
    expect(evaluateAclAofHazard(input({ appendonly: 'no' }))).toBeNull();
  });

  it('returns null when the default user is enabled', () => {
    expect(
      evaluateAclAofHazard(input({ aclGetUserResult: resp3User(['on'], '-@all', '', '') })),
    ).toBeNull();
  });

  it('returns null when default is off but carries the unrestricted workaround grant', () => {
    expect(
      evaluateAclAofHazard(input({ aclGetUserResult: resp3User(['off'], '+@all', '~*', '&*') })),
    ).toBeNull();
  });

  it('treats allkeys/allchannels/allcommands flags as the workaround grant', () => {
    expect(
      evaluateAclAofHazard(
        input({
          aclGetUserResult: resp3User(['off', 'allkeys', 'allchannels'], 'allcommands', '', ''),
        }),
      ),
    ).toBeNull();
  });

  it('does not accept a partial workaround (commands granted but keys restricted)', () => {
    const finding = evaluateAclAofHazard(
      input({ aclGetUserResult: resp3User(['off'], '+@all', '~app:*', '&*') }),
    );
    expect(finding?.status).toBe('hazard');
  });

  it('does not accept +@all when a later rule denies a command category', () => {
    const finding = evaluateAclAofHazard(
      input({ aclGetUserResult: resp3User(['off'], '+@all -@transaction', '~*', '&*') }),
    );
    expect(finding?.status).toBe('hazard');
  });

  it('does not accept +@all when a later rule denies individual commands', () => {
    const finding = evaluateAclAofHazard(
      input({ aclGetUserResult: resp3User(['off'], '+@all -exec -multi', '~*', '&*') }),
    );
    expect(finding?.status).toBe('hazard');
  });

  it('does not accept the allcommands flag when the rules carry an explicit denial', () => {
    const finding = evaluateAclAofHazard(
      input({
        aclGetUserResult: resp3User(['off', 'allkeys', 'allchannels'], 'allcommands -exec', '', ''),
      }),
    );
    expect(finding?.status).toBe('hazard');
  });

  it('returns an unverified finding when ACL GETUSER was denied', () => {
    const finding = evaluateAclAofHazard(input({ aclGetUserResult: 'denied' }));
    expect(finding?.status).toBe('unverified');
    expect(finding?.message).toContain('could not verify');
  });

  it('returns an unverified finding when ACL GETUSER returns nil', () => {
    // Bugbot (#337): a nil reply must not read as "clean" — only a positively
    // verified safe config may return null. Same contract as the denied path.
    const finding = evaluateAclAofHazard(input({ aclGetUserResult: null }));
    expect(finding?.status).toBe('unverified');
    expect(finding?.message).toContain('could not verify');
  });

  it('returns an unverified finding when the ACL GETUSER reply is unparseable', () => {
    const finding = evaluateAclAofHazard(input({ aclGetUserResult: 42 }));
    expect(finding?.status).toBe('unverified');
  });

  it('returns null below version 6.0 (pre-ACL servers)', () => {
    expect(evaluateAclAofHazard(input({ version: '5.0.7' }))).toBeNull();
  });

  it('still evaluates when the version is unknown', () => {
    const finding = evaluateAclAofHazard(input({ version: null }));
    expect(finding?.status).toBe('hazard');
  });
});

describe('evaluateAppendfsyncHazard', () => {
  const fsyncInput = (over: Partial<AppendfsyncHazardInput>): AppendfsyncHazardInput => {
    return {
      appendonly: 'yes',
      appendfsync: 'always',
      aofDelayedFsync: 0,
      delayedFsyncRisingStreak: 0,
      aofLastWriteStatus: 'ok',
      latencyEvents: [],
      ...over,
    };
  };

  it('returns null when AOF is off, even with appendfsync=always', () => {
    expect(evaluateAppendfsyncHazard(fsyncInput({ appendonly: 'no' }))).toBeNull();
    expect(evaluateAppendfsyncHazard(fsyncInput({ appendonly: null }))).toBeNull();
  });

  it('raises a low-severity advisory for always with no symptoms', () => {
    const finding = evaluateAppendfsyncHazard(fsyncInput({}));
    expect(finding).not.toBeNull();
    expect(finding?.id).toBe('appendfsync-always-blocking');
    expect(finding?.severity).toBe('info');
    expect(finding?.status).toBe('advisory');
    expect(finding?.message).toContain('appendfsync=always');
    expect(finding?.message).toContain('everysec');
    expect(finding?.message).toContain('valkey#3515');
  });

  it('does not escalate always on a rising aof_delayed_fsync', () => {
    // The engine only increments aof_delayed_fsync in the everysec branch of
    // flushAppendOnlyFile(); under always the fsync is inline, so the counter
    // cannot move. Escalating on it here would be an unreachable path.
    const finding = evaluateAppendfsyncHazard(
      fsyncInput({ aofDelayedFsync: 42, delayedFsyncRisingStreak: 3 }),
    );
    expect(finding?.severity).toBe('info');
    expect(finding?.status).toBe('advisory');
    expect(finding?.message).not.toContain('aof_delayed_fsync');
  });

  it('escalates when the aof-fsync-always LATENCY event is present', () => {
    const finding = evaluateAppendfsyncHazard(
      fsyncInput({ latencyEvents: ['aof-fsync-always', 'command'] }),
    );
    expect(finding?.severity).toBe('warning');
    expect(finding?.status).toBe('hazard');
    expect(finding?.message).toContain('aof-fsync-always');
  });

  it('escalates when aof_last_write_status is not ok', () => {
    const finding = evaluateAppendfsyncHazard(fsyncInput({ aofLastWriteStatus: 'err' }));
    expect(finding?.severity).toBe('warning');
    expect(finding?.status).toBe('hazard');
    expect(finding?.message).toContain('aof_last_write_status');
  });

  it('stays silent for a healthy everysec', () => {
    expect(evaluateAppendfsyncHazard(fsyncInput({ appendfsync: 'everysec' }))).toBeNull();
  });

  it('stays silent for everysec on a single delayed-fsync rise', () => {
    expect(
      evaluateAppendfsyncHazard(
        fsyncInput({ appendfsync: 'everysec', aofDelayedFsync: 7, delayedFsyncRisingStreak: 1 }),
      ),
    ).toBeNull();
  });

  it('flags everysec when aof_delayed_fsync climbs steadily', () => {
    const finding = evaluateAppendfsyncHazard(
      fsyncInput({ appendfsync: 'everysec', aofDelayedFsync: 9, delayedFsyncRisingStreak: 2 }),
    );
    expect(finding).not.toBeNull();
    expect(finding?.id).toBe('appendfsync-everysec-backlog');
    expect(finding?.severity).toBe('warning');
    expect(finding?.status).toBe('hazard');
    expect(finding?.message).toContain('aof_delayed_fsync');
    expect(finding?.message).toContain('9');
  });

  it('returns null for no/unknown appendfsync values', () => {
    expect(evaluateAppendfsyncHazard(fsyncInput({ appendfsync: 'no' }))).toBeNull();
    expect(evaluateAppendfsyncHazard(fsyncInput({ appendfsync: null }))).toBeNull();
  });
});

describe('evaluateClusterCrcHazard', () => {
  it('fires when cluster mode is on and cluster-crc-enabled is off', () => {
    const finding = evaluateClusterCrcHazard({
      clusterEnabled: 'yes',
      clusterCrcEnabled: 'no',
    });
    expect(finding?.id).toBe('cluster-crc-disabled');
    expect(finding?.status).toBe('advisory');
    expect(finding?.severity).toBe('warning');
  });

  it('returns null when the CRC check is already enabled', () => {
    expect(
      evaluateClusterCrcHazard({ clusterEnabled: 'yes', clusterCrcEnabled: 'yes' }),
    ).toBeNull();
  });

  it('returns null on a standalone (non-cluster) node', () => {
    expect(
      evaluateClusterCrcHazard({ clusterEnabled: 'no', clusterCrcEnabled: 'no' }),
    ).toBeNull();
  });

  it('returns null when the parameter is absent (build predates valkey#4201)', () => {
    expect(
      evaluateClusterCrcHazard({ clusterEnabled: 'yes', clusterCrcEnabled: null }),
    ).toBeNull();
  });

  it('is unverified (not clean) when cluster-enabled cannot be read', () => {
    // A filtered/empty CONFIG GET resolves cluster-enabled to null without
    // throwing; cluster mode is then unknown and must not read as clean.
    const finding = evaluateClusterCrcHazard({ clusterEnabled: null, clusterCrcEnabled: null });
    expect(finding?.id).toBe('cluster-crc-disabled');
    expect(finding?.status).toBe('unverified');
    expect(finding?.severity).toBe('warning');
  });
});

describe('evaluateSentinelDnsResolutionHazard', () => {
  const base: SentinelDnsHazardInput = {
    isSentinel: true,
    resolveHostnames: 'yes',
    monitoredAddresses: ['sentinel-primary'],
    monitoredAddressesComplete: true,
    announceIp: null,
    announceHostnames: null,
  };

  it('flags Sentinel with resolve-hostnames yes and a hostname monitored target', () => {
    const finding = evaluateSentinelDnsResolutionHazard(base);
    expect(finding?.id).toBe('sentinel-dns-resolution-blocking');
    expect(finding?.severity).toBe('warning');
    expect(finding?.status).toBe('advisory');
  });

  it('does not flag on announce-hostnames yes alone when every target is an IP literal', () => {
    // announce-hostnames only changes how existing addresses are FORMATTED in replies;
    // it does not introduce a hostname. With it on, an all-IP reply is trustworthy, so
    // this must be a confident clean, not a false-positive advisory.
    expect(
      evaluateSentinelDnsResolutionHazard({
        ...base,
        monitoredAddresses: ['10.0.0.1'],
        announceIp: '10.0.0.9',
        announceHostnames: 'yes',
      }),
    ).toBeNull();
  });

  it('flags when announce-ip itself is a hostname', () => {
    const finding = evaluateSentinelDnsResolutionHazard({
      ...base,
      monitoredAddresses: ['10.0.0.1'],
      announceIp: 'valkey-0.valkey-headless',
    });
    expect(finding?.id).toBe('sentinel-dns-resolution-blocking');
  });

  it('stays silent on a non-Sentinel server', () => {
    expect(evaluateSentinelDnsResolutionHazard({ ...base, isSentinel: false })).toBeNull();
  });

  it('stays silent when resolve-hostnames is off', () => {
    expect(evaluateSentinelDnsResolutionHazard({ ...base, resolveHostnames: 'no' })).toBeNull();
  });

  it('stays silent when resolve-hostnames is unreadable (predictive, no false positive)', () => {
    expect(evaluateSentinelDnsResolutionHazard({ ...base, resolveHostnames: null })).toBeNull();
  });

  it('stays silent when every target is an IP literal AND announce-hostnames yes confirms the reply shows hostnames', () => {
    // announce-hostnames yes means a configured hostname WOULD appear in the reply, so
    // an all-IP view is conclusive — no hazard.
    expect(
      evaluateSentinelDnsResolutionHazard({
        ...base,
        monitoredAddresses: ['10.0.0.1', '10.0.0.2', '::1'],
        announceIp: '10.0.0.9',
        announceHostnames: 'yes',
      }),
    ).toBeNull();
  });

  it('reports unverified when only IPs are observed but announce-hostnames is not yes (resolved IPs may hide a hostname)', () => {
    // With announce-hostnames no/unset, SENTINEL MASTERS/REPLICAS report resolved IPs,
    // so an all-IP view cannot rule out a configured hostname — report unverified, not
    // a false clean.
    const finding = evaluateSentinelDnsResolutionHazard({
      ...base,
      monitoredAddresses: ['10.0.0.1', '10.0.0.2', '::1'],
      announceIp: '10.0.0.9',
      announceHostnames: 'no',
    });
    expect(finding?.id).toBe('sentinel-dns-resolution-blocking');
    expect(finding?.status).toBe('unverified');
  });

  it('reports unverified when the address probe is incomplete, even with announce-hostnames yes', () => {
    // MASTERS/REPLICAS partially failed, so an absent hostname is not conclusive even
    // though announce-hostnames yes would otherwise make the all-IP view trustworthy.
    const finding = evaluateSentinelDnsResolutionHazard({
      ...base,
      monitoredAddresses: ['10.0.0.1'],
      monitoredAddressesComplete: false,
      announceIp: '10.0.0.9',
      announceHostnames: 'yes',
    });
    expect(finding?.id).toBe('sentinel-dns-resolution-blocking');
    expect(finding?.status).toBe('unverified');
  });

  it('does not read Sentinel\'s "?" placeholder or empty values as a hostname', () => {
    // announce-hostnames yes so the all-non-hostname view is conclusive: "?"/"" must
    // not be treated as hostnames, so this is a confident clean.
    expect(
      evaluateSentinelDnsResolutionHazard({
        ...base,
        monitoredAddresses: ['?', ''],
        announceHostnames: 'yes',
      }),
    ).toBeNull();
  });
});

describe('evaluateForkCheckBasisHazard', () => {
  const MiB = 1024 * 1024;
  const GiB = 1024 * MiB;
  const container = { maxmemory: 512 * MiB, totalSystemMemory: 8_287_539_200, limitKnown: false };

  it('advises when maxmemory is a small part of the host memory and no limit is known', () => {
    const finding = evaluateForkCheckBasisHazard(container);

    expect(finding).toMatchObject({
      id: 'fork-check-host-memory',
      severity: 'info',
      status: 'advisory',
    });
    expect(finding?.message).toContain("judged against the host's memory (7.7GB)");
    expect(finding?.message).toContain('maxmemory (512MB)');
    expect(finding?.message).toContain("set the connection's memory limit");
    expect(finding?.message).toContain('DB_MEMORY_LIMIT_BYTES');
  });

  it('says that it is a guess, and how to clear it on a host', () => {
    const finding = evaluateForkCheckBasisHazard(container);

    expect(finding?.message).toContain('so this is a guess');
    expect(finding?.message).toContain(
      "set the limit to the host's memory or above to clear this: the check stays judged against the host's memory",
    );
  });

  it('is quiet once a memory limit is known', () => {
    expect(evaluateForkCheckBasisHazard({ ...container, limitKnown: true })).toBeNull();
  });

  it('is quiet on a host sized for its maxmemory', () => {
    expect(
      evaluateForkCheckBasisHazard({
        maxmemory: 6 * GiB,
        totalSystemMemory: 16 * GiB,
        limitKnown: false,
      }),
    ).toBeNull();
  });

  it('is quiet without a maxmemory, and when INFO memory was not read', () => {
    expect(evaluateForkCheckBasisHazard({ ...container, maxmemory: 0 })).toBeNull();
    expect(evaluateForkCheckBasisHazard({ ...container, maxmemory: null })).toBeNull();
    expect(evaluateForkCheckBasisHazard({ ...container, totalSystemMemory: null })).toBeNull();
  });
});
