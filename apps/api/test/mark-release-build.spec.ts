import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const script = join(__dirname, '..', 'scripts', 'mark-release-build.mjs');
const compiled =
  '"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });\n' +
  "exports.RELEASE_BUILD = void 0;\nexports.RELEASE_BUILD = '__BETTERDB_RELEASE_BUILD__' === 'true';\n";

describe('mark-release-build', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mark-release-build-'));
    file = join(dir, 'build-flags.js');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const run = () => execFileSync(process.execPath, [script, file], { stdio: 'pipe' });

  it('replaces the placeholder', () => {
    writeFileSync(file, compiled);
    run();
    const out = readFileSync(file, 'utf8');
    expect(out).toContain("exports.RELEASE_BUILD = 'true' === 'true';");
    expect(out).not.toContain('__BETTERDB_RELEASE_BUILD__');
  });

  it('accepts output it already marked', () => {
    writeFileSync(file, compiled);
    run();
    expect(() => run()).not.toThrow();
  });

  it('fails when the placeholder is missing', () => {
    writeFileSync(file, 'exports.RELEASE_BUILD = false;\n');
    expect(() => run()).toThrow();
  });

  it('fails when the file is missing', () => {
    expect(() => run()).toThrow();
  });
});
