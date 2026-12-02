#!/usr/bin/env node

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workflowDir = join(repoRoot, '.github/workflows');

const TRIGGER = /(?<![\w-])(["']?)pull_request\1\s*:/g;
const FILTER = /(?<![\w-])(["']?)branches(-ignore)?\1\s*:/;

const withoutComments = (text) =>
  text
    .split('\n')
    .map((line) => line.replace(/(^|\s)#.*$/, '$1'))
    .join('\n');

function flowValue(text, open) {
  let depth = 0;
  for (let at = open; at < text.length; at++) {
    if (text[at] === '{') depth++;
    if (text[at] === '}' && --depth === 0) return text.slice(open, at + 1);
  }
  return text.slice(open);
}

function blockValue(lines, lineIndex, column) {
  const body = [];
  for (let next = lineIndex + 1; next < lines.length; next++) {
    const line = lines[next];
    if (line.trim() === '') continue;
    if (line.length - line.trimStart().length <= column) break;
    body.push(line);
  }
  return body.join('\n');
}

function branchFilters(file) {
  const text = withoutComments(readFileSync(join(workflowDir, file), 'utf8'));
  const lines = text.split('\n');
  const found = [];
  for (const match of text.matchAll(TRIGGER)) {
    const start = match.index;
    const lineIndex = text.slice(0, start).split('\n').length - 1;
    const lineStart = text.lastIndexOf('\n', start - 1) + 1;
    const afterColon = start + match[0].length;
    const lineEnd = text.indexOf('\n', afterColon);
    const rest = text.slice(afterColon, lineEnd === -1 ? text.length : lineEnd).trim();
    const value = rest.startsWith('{')
      ? flowValue(text, text.indexOf('{', afterColon))
      : rest === ''
        ? blockValue(lines, lineIndex, start - lineStart)
        : rest;
    if (FILTER.test(value)) found.push(lineIndex + 1);
  }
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
