#!/usr/bin/env node

// Installs a packed CLI tarball into an empty directory, as npx does, checks
// that `betterdb --version` reports the packed version, and checks that the
// bundled server starts with no saved config. Catches runtime imports that the
// bundle left out and dependencies missing from package.json.
//
// Usage: node scripts/smoke-test.mjs <path-to-tarball> [storage-type]

import { execFileSync, spawn } from 'child_process';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';

const tarball = process.argv[2];
const storageType = process.argv[3] ?? 'memory';
const port = 3901;
const timeoutMs = 90_000;

if (!tarball) {
  console.error('Usage: node scripts/smoke-test.mjs <path-to-tarball> [storage-type]');
  process.exit(1);
}

const workDir = mkdtempSync(join(tmpdir(), 'betterdb-cli-smoke-'));
let server = null;
let output = '';

function finish(code, message) {
  if (server && server.exitCode === null) server.kill('SIGTERM');
  if (code !== 0) process.stderr.write(output.slice(-4000));
  console.log(message);
  rmSync(workDir, { recursive: true, force: true });
  process.exit(code);
}

try {
  execFileSync('npm', ['install', '--no-audit', '--no-fund', '--omit=dev', resolve(tarball)], {
    cwd: workDir,
    stdio: 'inherit',
  });
} catch {
  finish(1, 'Smoke test failed: npm install of the tarball failed');
}

const pkgDir = join(workDir, 'node_modules', '@betterdb', 'monitor');
const bin = join(pkgDir, 'bin', 'betterdb.js');

// The CLI must report the version it was packed with
const expectedVersion = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).version;
let reportedVersion = '';
try {
  reportedVersion = execFileSync(process.execPath, [bin, '--version'], {
    cwd: workDir,
    env: { ...process.env, HOME: workDir, USERPROFILE: workDir },
    encoding: 'utf8',
    timeout: 30_000,
  }).trim();
} catch {
  finish(1, 'Smoke test failed: betterdb --version exited with an error');
}
if (reportedVersion !== expectedVersion) {
  finish(1, `Smoke test failed: betterdb --version printed '${reportedVersion}', expected '${expectedVersion}'`);
}
console.log(`betterdb --version reports ${reportedVersion}`);

server = spawn(
  process.execPath,
  [bin, '--no-setup', '--port', String(port), '--storage-type', storageType],
  {
    cwd: workDir,
    // An empty HOME means no saved config, so this also covers --no-setup defaults
    // PORT and STORAGE_TYPE take precedence over the CLI flags, so pin them too
    env: {
      ...process.env,
      HOME: workDir,
      USERPROFILE: workDir,
      PORT: String(port),
      STORAGE_TYPE: storageType,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);
server.stdout.on('data', (chunk) => (output += chunk));
server.stderr.on('data', (chunk) => (output += chunk));
server.on('exit', (code) => finish(1, `Smoke test failed: server exited with code ${code} before it started`));

const deadline = Date.now() + timeoutMs;
while (Date.now() < deadline) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health/live`, {
      signal: AbortSignal.timeout(Math.max(1, Math.min(5_000, deadline - Date.now()))),
    });
    if (res.ok) {
      server.removeAllListeners('exit');
      finish(0, `Smoke test passed: server answered on port ${port} (storage ${storageType})`);
    }
  } catch {
    // not listening yet, or the request timed out
  }
  await new Promise((r) => setTimeout(r, 1000));
}
finish(1, `Smoke test failed: server did not answer within ${timeoutMs / 1000}s`);
