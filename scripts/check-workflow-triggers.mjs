#!/usr/bin/env node

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workflowDir = join(repoRoot, '.github/workflows');

const indentOf = (line) => line.length - line.trimStart().length;

function branchFilters(file) {
  const lines = readFileSync(join(workflowDir, file), 'utf8').split('\n');
  const found = [];
  lines.forEach((line, index) => {
    const trigger = line.match(/^(\s*)pull_request:\s*(.*)$/);
    if (!trigger) return;
    if (/\bbranches(-ignore)?\s*:/.test(trigger[2])) {
      found.push(index + 1);
      return;
    }
    const indent = trigger[1].length;
    for (let next = index + 1; next < lines.length; next++) {
      const body = lines[next];
      if (body.trim() === '' || body.trimStart().startsWith('#')) continue;
      if (indentOf(body) <= indent) break;
      if (/^\s*branches(-ignore)?\s*:/.test(body)) found.push(next + 1);
    }
  });
  return found;
}

const problems = readdirSync(workflowDir)
  .filter((file) => /\.ya?ml$/.test(file))
  .flatMap((file) =>
    branchFilters(file).map(
      (line) =>
        `.github/workflows/${file}:${line}: pull_request is limited to some base branches, so stacked PRs skip this workflow`,
    ),
  );

if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}
console.log('No pull_request trigger is limited to some base branches');
