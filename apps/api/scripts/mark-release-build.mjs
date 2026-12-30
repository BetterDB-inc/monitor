/**
 * Post-build script: marks the compiled API as a release build by replacing the
 * placeholder in proprietary/licenses/build-flags. Fails the build when the
 * placeholder is missing, so a build can never skip it without noticing.
 *
 * Usage: node scripts/mark-release-build.mjs [path-to-compiled-build-flags.js]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const target =
  process.argv[2] ?? resolve(__dirname, '../dist/proprietary/licenses/build-flags.js');

const PLACEHOLDER = "'__BETTERDB_RELEASE_BUILD__'";
const MARKED = "'true'";

let source;
try {
  source = readFileSync(target, 'utf8');
} catch (err) {
  console.error(`mark-release-build: cannot read ${target}: ${err.message}`);
  process.exit(1);
}

if (source.includes(PLACEHOLDER)) {
  writeFileSync(target, source.replaceAll(PLACEHOLDER, MARKED));
  console.log(`mark-release-build: marked ${target}`);
} else if (/RELEASE_BUILD\s*=\s*'true'\s*===\s*'true'/.test(source)) {
  // Already marked by an earlier run on the same output.
  console.log(`mark-release-build: ${target} is already marked`);
} else {
  console.error(`mark-release-build: placeholder not found in ${target}`);
  process.exit(1);
}
