import {
  HOST_MEMORY_CONTAINER_RATIO,
  MEMORY_LIMIT_MAX_BYTES,
  MEMORY_LIMIT_MIN_BYTES,
  effectiveMemoryLimit,
  hostMemoryLooksShared,
  memoryLimitBasisText,
  memoryLimitLooksMissing,
  normalizeMemoryLimitBytes,
} from '../memory-limit';

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

describe('normalizeMemoryLimitBytes', () => {
  it('keeps whole bytes from 1 MiB up, also when stored as text', () => {
    expect(MEMORY_LIMIT_MIN_BYTES).toBe(MiB);
    expect(normalizeMemoryLimitBytes(768 * MiB)).toBe(768 * MiB);
    expect(normalizeMemoryLimitBytes('805306368')).toBe(805306368);
    expect(normalizeMemoryLimitBytes(MiB)).toBe(MiB);
    expect(normalizeMemoryLimitBytes(MEMORY_LIMIT_MAX_BYTES)).toBe(MEMORY_LIMIT_MAX_BYTES);
  });

  it.each([
    0,
    -1,
    1,
    768,
    MiB - 1,
    '768',
    1.5,
    NaN,
    Infinity,
    MEMORY_LIMIT_MAX_BYTES + 1,
    '',
    ' ',
    'abc',
    null,
    undefined,
    {},
  ])('takes %p as no limit', (value) => {
    expect(normalizeMemoryLimitBytes(value)).toBeNull();
  });
});

describe('effectiveMemoryLimit', () => {
  const explicit = { bytes: 768 * MiB, basis: 'explicit' as const };
  const platform = { bytes: 1 * GiB, basis: 'platform' as const };

  it('takes a known limit ahead of the host memory', () => {
    expect(effectiveMemoryLimit(explicit, 8 * GiB)).toEqual(explicit);
    expect(effectiveMemoryLimit(platform, 8 * GiB)).toEqual(platform);
  });

  it('takes the host memory when no limit is known', () => {
    expect(effectiveMemoryLimit(null, 8 * GiB)).toEqual({ bytes: 8 * GiB, basis: 'host' });
  });

  it('takes a known limit when the host memory is not reported', () => {
    expect(effectiveMemoryLimit(explicit, null)).toEqual(explicit);
    expect(effectiveMemoryLimit(explicit, 0)).toEqual(explicit);
  });

  it('takes the host memory when the limit is above it', () => {
    expect(effectiveMemoryLimit({ bytes: 16 * GiB, basis: 'explicit' }, 8 * GiB)).toEqual({
      bytes: 8 * GiB,
      basis: 'host',
    });
  });

  it('takes the host memory when the limit is the whole of it', () => {
    expect(effectiveMemoryLimit({ bytes: 8 * GiB, basis: 'explicit' }, 8 * GiB)).toEqual({
      bytes: 8 * GiB,
      basis: 'host',
    });
    expect(effectiveMemoryLimit({ bytes: 8 * GiB - 1, basis: 'explicit' }, 8 * GiB)).toEqual({
      bytes: 8 * GiB - 1,
      basis: 'explicit',
    });
  });

  it('is null when neither is known', () => {
    expect(effectiveMemoryLimit(null, null)).toBeNull();
    expect(effectiveMemoryLimit(null, 0)).toBeNull();
  });
});

describe('hostMemoryLooksShared', () => {
  it('holds from four times maxmemory up', () => {
    expect(HOST_MEMORY_CONTAINER_RATIO).toBe(4);
    expect(hostMemoryLooksShared(512 * MiB, 8_287_539_200)).toBe(true);
    expect(hostMemoryLooksShared(2 * GiB, 8 * GiB)).toBe(true);
  });

  it('does not hold on a host sized for its maxmemory', () => {
    expect(hostMemoryLooksShared(4 * GiB, 8 * GiB)).toBe(false);
    expect(hostMemoryLooksShared(6 * GiB, 16 * GiB)).toBe(false);
    expect(hostMemoryLooksShared(2 * GiB + 1, 8 * GiB)).toBe(false);
  });

  it('does not hold without a maxmemory or without the host memory', () => {
    expect(hostMemoryLooksShared(0, 64 * GiB)).toBe(false);
    expect(hostMemoryLooksShared(null, 64 * GiB)).toBe(false);
    expect(hostMemoryLooksShared(512 * MiB, null)).toBe(false);
    expect(hostMemoryLooksShared(512 * MiB, 0)).toBe(false);
  });
});

describe('memoryLimitLooksMissing', () => {
  it('holds when no limit is known and the host memory looks shared', () => {
    expect(memoryLimitLooksMissing(false, 512 * MiB, 8_287_539_200)).toBe(true);
  });

  it('does not hold once a limit is known, also one above the host memory', () => {
    expect(memoryLimitLooksMissing(true, 512 * MiB, 8_287_539_200)).toBe(false);
  });

  it('does not hold on a host sized for its maxmemory', () => {
    expect(memoryLimitLooksMissing(false, 4 * GiB, 8 * GiB)).toBe(false);
    expect(memoryLimitLooksMissing(false, null, 8 * GiB)).toBe(false);
    expect(memoryLimitLooksMissing(false, 512 * MiB, null)).toBe(false);
  });
});

describe('memoryLimitBasisText', () => {
  it('names each basis', () => {
    expect(memoryLimitBasisText('explicit')).toBe("the connection's memory limit");
    expect(memoryLimitBasisText('platform')).toBe("the platform's memory limit");
    expect(memoryLimitBasisText('host')).toBe('total system memory');
  });
});
