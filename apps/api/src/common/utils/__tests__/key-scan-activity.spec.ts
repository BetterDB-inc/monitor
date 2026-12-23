import {
  KEY_SCAN_SETTLE_MS,
  keyScanAffects,
  noteKeyScanEnd,
  noteKeyScanStart,
  resetKeyScanActivity,
} from '../key-scan-activity';

describe('key scan activity', () => {
  beforeEach(resetKeyScanActivity);

  it('covers a server from the start of a scan until shortly after its end', () => {
    expect(keyScanAffects('run-a', 1000)).toBe(false);

    noteKeyScanStart('run-a');
    expect(keyScanAffects('run-a', 1000)).toBe(true);
    expect(keyScanAffects('run-b', 1000)).toBe(false);
    expect(keyScanAffects(undefined, 1000)).toBe(false);

    noteKeyScanEnd('run-a', 2000);
    expect(keyScanAffects('run-a', 2000 + KEY_SCAN_SETTLE_MS)).toBe(true);
    expect(keyScanAffects('run-a', 2001 + KEY_SCAN_SETTLE_MS)).toBe(false);
  });

  it('stays active until every overlapping scan of the server has ended', () => {
    noteKeyScanStart('run-a');
    noteKeyScanStart('run-a');

    noteKeyScanEnd('run-a', 1000);
    expect(keyScanAffects('run-a', 60_000)).toBe(true);

    noteKeyScanEnd('run-a', 2000);
    expect(keyScanAffects('run-a', 60_000)).toBe(false);
  });
});
