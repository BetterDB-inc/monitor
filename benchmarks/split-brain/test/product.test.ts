import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type ProductPin, pinStamp, resultsPin, writeResultsPin } from '../src/product';

const oldPin: ProductPin = {
  commit: '0000abcd',
  files: { 'proprietary/anomaly-detection/types.ts': 'a'.repeat(64), 'retired/file.ts': 'b'.repeat(64) },
};

test('a results set is reported against its own pin, not the working tree', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bench-pin-'));
  try {
    writeResultsPin(dir, oldPin);
    assert.deepEqual(resultsPin(dir), oldPin);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an old pin keeps its stamp when it lists files the bench no longer pins', () => {
  assert.equal(pinStamp(oldPin).files.length, 16);
  const changed: ProductPin = { ...oldPin, files: { ...oldPin.files, 'retired/file.ts': 'c'.repeat(64) } };
  assert.notEqual(pinStamp(changed).files, pinStamp(oldPin).files);
});
